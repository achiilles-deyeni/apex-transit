'use strict';
const dns = require('node:dns');
dns.setServers(['8.8.8.8', '1.1.1.1']);

const bcrypt = require('bcrypt');
const { env } = require('../src/config/env');
const { connectDB, disconnectDB, ensureAllIndexes } = require('../src/config/db');
const {
  Stop,
  Route,
  Bus,
  Trip,
  AdminUser,
  Setting,
  ALL_MODELS,
} = require('../src/models');
const { parseAccraDateTime, toAccraDateString } = require('../src/utils/time');

function buildCoachLayout(rows = 11, seatPrefix = '') {
  // 2+2 aisle layout with driver on row 0 col 0, door on row 0 col 4, back row 5 across
  const seats = [];
  const cols = 5; // A, B, aisle, C, D

  // Row 0: Driver, empty, empty, empty, Door
  seats.push({ row: 0, col: 0, type: 'driver', label: '' });
  seats.push({ row: 0, col: 1, type: 'empty', label: '' });
  seats.push({ row: 0, col: 2, type: 'aisle', label: '' });
  seats.push({ row: 0, col: 3, type: 'empty', label: '' });
  seats.push({ row: 0, col: 4, type: 'door', label: '' });

  let num = 1;
  for (let r = 1; r <= rows; r += 1) {
    if (r === rows) {
      // Back bench: 5 seats across
      for (let c = 0; c < cols; c += 1) {
        seats.push({ row: r, col: c, type: 'seat', label: `${seatPrefix}${num}` });
        num += 1;
      }
    } else {
      seats.push({ row: r, col: 0, type: 'seat', label: `${seatPrefix}${num}` });
      num += 1;
      seats.push({ row: r, col: 1, type: 'seat', label: `${seatPrefix}${num}` });
      num += 1;
      seats.push({ row: r, col: 2, type: 'aisle', label: '' });
      seats.push({ row: r, col: 3, type: 'seat', label: `${seatPrefix}${num}` });
      num += 1;
      seats.push({ row: r, col: 4, type: 'seat', label: `${seatPrefix}${num}` });
      num += 1;
    }
  }

  return { layoutRows: rows + 1, layoutCols: cols, seats };
}

function buildSprinterLayout() {
  // 15-seater Sprinter layout (driver + front passenger + 4 rows behind)
  const seats = [
    { row: 0, col: 0, type: 'driver', label: '' },
    { row: 0, col: 1, type: 'empty', label: '' },
    { row: 0, col: 2, type: 'seat', label: '1' },
    { row: 0, col: 3, type: 'seat', label: '2' },

    { row: 1, col: 0, type: 'seat', label: '3' },
    { row: 1, col: 1, type: 'seat', label: '4' },
    { row: 1, col: 2, type: 'aisle', label: '' },
    { row: 1, col: 3, type: 'seat', label: '5' },

    { row: 2, col: 0, type: 'seat', label: '6' },
    { row: 2, col: 1, type: 'seat', label: '7' },
    { row: 2, col: 2, type: 'aisle', label: '' },
    { row: 2, col: 3, type: 'seat', label: '8' },

    { row: 3, col: 0, type: 'seat', label: '9' },
    { row: 3, col: 1, type: 'seat', label: '10' },
    { row: 3, col: 2, type: 'aisle', label: '' },
    { row: 3, col: 3, type: 'seat', label: '11' },

    { row: 4, col: 0, type: 'seat', label: '12' },
    { row: 4, col: 1, type: 'seat', label: '13' },
    { row: 4, col: 2, type: 'seat', label: '14' },
    { row: 4, col: 3, type: 'seat', label: '15' },
  ];
  return { layoutRows: 5, layoutCols: 4, seats };
}

async function seedDatabase({ quiet = false } = {}) {
  const log = (...args) => {
    if (!quiet) console.log(...args);
  };

  await ensureAllIndexes(ALL_MODELS);

  // 1. Settings (editable by admin)
  await Setting.findOneAndUpdate(
    { key: 'global' },
    {
      $setOnInsert: {
        key: 'global',
        checkoutHoldMinutes: env.DEFAULT_CHECKOUT_HOLD_MINUTES,
        reservationHours: env.DEFAULT_RESERVATION_HOURS,
        defaultSeatCutoffMinutes: env.DEFAULT_SEAT_CUTOFF_MINUTES,
        defaultBookingCloseMinutes: env.DEFAULT_BOOKING_CLOSE_MINUTES,
        maxSeatsPerBooking: env.DEFAULT_MAX_SEATS_PER_BOOKING,
        senderId: env.SMS_SENDER_ID,
        freePerksText: 'Free luggage and snacks included on every Apex Transit trip.',
        supportContacts: [
          { name: 'Edem', phone: '0596011955', order: 1 },
          { name: 'Kelvin', phone: '0552616090', order: 2 },
          { name: 'Eugene', phone: '0554904625', order: 3 },
          { name: 'Ocansey', phone: '0207364783', order: 4 },
        ],
      },
    },
    { upsert: true, new: true }
  );
  log('✓ Settings ready');

  // 2. Stops (Tema -> China Mall -> Accra Mall -> Mallam -> Kasoa -> UMaT)
  const stopDefs = [
    { name: 'Tema', slug: 'tema', landmark: 'Community 1 / Motorway Roundabout', defaultOrder: 1 },
    { name: 'China Mall', slug: 'china-mall', landmark: 'Spintex China Mall frontage', defaultOrder: 2 },
    { name: 'Accra Mall', slug: 'accra-mall', landmark: 'Tetteh Quarshie / Accra Mall bus bay', defaultOrder: 3 },
    { name: 'Mallam', slug: 'mallam', landmark: 'Mallam Junction overpass', defaultOrder: 4 },
    { name: 'Kasoa', slug: 'kasoa', landmark: 'Kasoa main station / overhead', defaultOrder: 5 },
    { name: 'UMaT', slug: 'umat', landmark: 'UMaT Main Campus, Tarkwa', defaultOrder: 6 },
  ];

  const stopBySlug = {};
  for (const def of stopDefs) {
    const doc = await Stop.findOneAndUpdate(
      { slug: def.slug },
      { $setOnInsert: { ...def, isActive: true } },
      { upsert: true, new: true }
    );
    stopBySlug[def.slug] = doc;
  }
  log(`✓ ${stopDefs.length} stops ready`);

  // 3. Routes
  // Tema -> UMaT: passengers board at Tema/China Mall/Accra Mall/Mallam/Kasoa, alight at China Mall/Accra Mall/Mallam/Kasoa/UMaT
  const temaToUmatStops = [
    { stopId: stopBySlug['tema']._id, order: 1, canPickup: true, canDropoff: false, isActive: true },
    { stopId: stopBySlug['china-mall']._id, order: 2, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['accra-mall']._id, order: 3, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['mallam']._id, order: 4, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['kasoa']._id, order: 5, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['umat']._id, order: 6, canPickup: false, canDropoff: true, isActive: true },
  ];

  const umatToTemaStops = [
    { stopId: stopBySlug['umat']._id, order: 1, canPickup: true, canDropoff: false, isActive: true },
    { stopId: stopBySlug['kasoa']._id, order: 2, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['mallam']._id, order: 3, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['accra-mall']._id, order: 4, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['china-mall']._id, order: 5, canPickup: true, canDropoff: true, isActive: true },
    { stopId: stopBySlug['tema']._id, order: 6, canPickup: false, canDropoff: true, isActive: true },
  ];

  const temaToUmat = await Route.findOneAndUpdate(
    { code: 'TEMA-UMAT' },
    {
      $setOnInsert: {
        name: 'Tema to UMaT',
        code: 'TEMA-UMAT',
        origin: 'Tema',
        destination: 'UMaT',
        stops: temaToUmatStops,
        isActive: true,
      },
    },
    { upsert: true, new: true }
  );

  const umatToTema = await Route.findOneAndUpdate(
    { code: 'UMAT-TEMA' },
    {
      $setOnInsert: {
        name: 'UMaT to Tema',
        code: 'UMAT-TEMA',
        origin: 'UMaT',
        destination: 'Tema',
        stops: umatToTemaStops,
        isActive: true,
      },
    },
    { upsert: true, new: true }
  );
  log('✓ 2 routes ready (Tema <-> UMaT)');

  // 4. Buses (45-seat coach and 15-seat Sprinter)
  const coachLayout = buildCoachLayout(11);
  let coach = await Bus.findOne({ name: 'Apex Executive Coach 1' });
  if (!coach) {
    coach = await Bus.create({
      name: 'Apex Executive Coach 1',
      plateNumber: 'GT-4821-26',
      ...coachLayout,
      capacity: coachLayout.seats.filter((s) => s.type === 'seat').length,
      isActive: true,
    });
  }

  const sprinterLayout = buildSprinterLayout();
  let sprinter = await Bus.findOne({ name: 'Apex Sprinter 1' });
  if (!sprinter) {
    sprinter = await Bus.create({
      name: 'Apex Sprinter 1',
      plateNumber: 'GR-2209-26',
      ...sprinterLayout,
      capacity: sprinterLayout.seats.filter((s) => s.type === 'seat').length,
      isActive: true,
    });
  }
  log(`✓ Buses ready (${coach.capacity}-seat coach, ${sprinter.capacity}-seat sprinter)`);

  // 5. Sample upcoming trips (only if none exist yet so admin changes aren't overwritten)
  const existingTrips = await Trip.countDocuments();
  if (existingTrips === 0) {
    const dayOffsets = [2, 3, 5];
    const tripsToCreate = [];
    for (const offset of dayOffsets) {
      const target = new Date(Date.now() + offset * 24 * 60 * 60 * 1000);
      const dateStr = toAccraDateString(target);

      const morningDep = parseAccraDateTime(dateStr, '06:00');
      tripsToCreate.push({
        routeId: temaToUmat._id,
        busId: coach._id,
        departureDate: dateStr,
        departureTime: '06:00',
        departureAt: morningDep,
        bookingClosesAt: new Date(morningDep.getTime() - env.DEFAULT_BOOKING_CLOSE_MINUTES * 60000),
        seatSelectionCutoffAt: new Date(morningDep.getTime() - env.DEFAULT_SEAT_CUTOFF_MINUTES * 60000),
        farePesewas: 19000, // GHS 190.00 (example only — editable by admin)
        capacity: coach.capacity,
        heldCount: 0,
        bookedCount: 0,
        status: 'scheduled',
      });

      const returnDep = parseAccraDateTime(dateStr, '08:00');
      tripsToCreate.push({
        routeId: umatToTema._id,
        busId: sprinter._id,
        departureDate: dateStr,
        departureTime: '08:00',
        departureAt: returnDep,
        bookingClosesAt: new Date(returnDep.getTime() - env.DEFAULT_BOOKING_CLOSE_MINUTES * 60000),
        seatSelectionCutoffAt: new Date(returnDep.getTime() - env.DEFAULT_SEAT_CUTOFF_MINUTES * 60000),
        farePesewas: 19000,
        capacity: sprinter.capacity,
        heldCount: 0,
        bookedCount: 0,
        status: 'scheduled',
      });
    }
    await Trip.insertMany(tripsToCreate);
    log(`✓ ${tripsToCreate.length} sample trips created`);
  } else {
    log(`• Skipped sample trips (${existingTrips} already exist)`);
  }

  // 6. Owner admin account
  const ownerEmail = env.SEED_OWNER_EMAIL.toLowerCase();
  const existingOwner = await AdminUser.findOne({ email: ownerEmail });
  if (!existingOwner) {
    const passwordHash = await bcrypt.hash(env.SEED_OWNER_PASSWORD, 12);
    await AdminUser.create({
      name: env.SEED_OWNER_NAME,
      email: ownerEmail,
      passwordHash,
      role: 'owner',
      isActive: true,
    });
    log(`✓ Owner account created: ${ownerEmail}`);
  } else {
    log(`• Owner account already exists: ${ownerEmail}`);
  }

  return { stopBySlug, temaToUmat, umatToTema, coach, sprinter };
}

if (require.main === module) {
  (async () => {
    try {
      await connectDB(env.MONGODB_URI);
      await seedDatabase();
      console.log('Seed complete.');
    } catch (err) {
      console.error('Seed failed:', err);
      process.exitCode = 1;
    } finally {
      await disconnectDB();
    }
  })();
}

module.exports = { seedDatabase, buildCoachLayout, buildSprinterLayout };
