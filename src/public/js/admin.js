document.addEventListener('DOMContentLoaded', function () {
  var app = document.getElementById('adminApp');
  if (!app) return;

  var role = app.dataset.role;
  var alertBox = document.getElementById('adminAlert');
  var el = window.Apex.el;
  var api = window.Apex.apiFetch;
  var tripsCache = [];
  var locationsCache = [];

  function notify(msg, type) {
    window.Apex.showAlert(alertBox, msg, type || 'success');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  document.getElementById('logoutBtn').addEventListener('click', async function () {
    await api('/api/admin/auth/logout', { method: 'POST' });
    window.location.href = '/admin/login';
  });

  async function loadOverview() {
    var data = await api('/api/admin/dashboard');
    var s = data.summary;
    var wrap = document.getElementById('summaryCards');
    wrap.textContent = '';
    var items = [
      ['Total Revenue', s.totalRevenueFormatted],
      ['Paid Bookings', String(s.paidBookings) + ' (' + s.paidSeats + ' seats)'],
      ['Active Reservations', String(s.activeReservations)],
      ['Upcoming Trips', String(s.upcomingTrips)],
      ['Payments Needing Attention', String(s.attentionPayments)],
      ['Failed SMS', String(s.failedSmsCount)],
    ];
    items.forEach(function (pair) {
      var col = el('div', { className: 'col-6 col-md-4 col-xl-2' });
      var card = el('div', { className: 'apx-card p-3 h-100' });
      card.appendChild(el('div', { className: 'small text-muted fw-bold text-uppercase' }, pair[0]));
      card.appendChild(el('div', { className: 'h4 fw-bold mt-1 mb-0', style: 'color:#060B5B;' }, pair[1]));
      col.appendChild(card);
      wrap.appendChild(col);
    });
  }

  function renderAdminGpsMap(gps) {
    var box = document.getElementById('adminGpsMap');
    var status = document.getElementById('gpsStatus');
    box.textContent = '';
    var hasGps = Boolean(gps && Number.isFinite(Number(gps.lat)) && Number.isFinite(Number(gps.lng)));
    var lat = hasGps ? Number(gps.lat) : 5.6037;
    var lng = hasGps ? Number(gps.lng) : -0.1870;
    var query = hasGps ? lat + ',' + lng : 'Ghana';

    status.textContent = '';
    if (hasGps && gps.updatedAt) {
      status.appendChild(el('span', { className: 'fw-bold' }, 'Last updated: ' + window.Apex.formatAccraDateTime(gps.updatedAt)));
      status.appendChild(el('a', {
        href: 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent(lat + ',' + lng),
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'ms-2 small fw-bold',
      }, 'Open in Google Maps ↗'));
      document.getElementById('gpsLat').value = lat;
      document.getElementById('gpsLng').value = lng;
    } else {
      status.textContent = 'No GPS location set yet. Enter coordinates or use your device location.';
    }

    var iframe = el('iframe', {
      title: 'Bus GPS Google Map',
      src: 'https://maps.google.com/maps?q=' + encodeURIComponent(query) + '&z=' + (hasGps ? 15 : 7) + '&output=embed',
      style: 'width:100%;height:280px;border:0;',
      loading: 'lazy',
    });
    box.appendChild(iframe);
  }

  function renderLocationsAndRouteEndpoints(locations, routes) {
    locationsCache = locations;
    var locWrap = document.getElementById('locationsList');
    locWrap.textContent = '';
    if (locations.length === 0) {
      locWrap.appendChild(el('div', { className: 'text-muted' }, 'No locations yet. Add at least two (e.g. Tema and UMaT).'));
    }
    locations.forEach(function (loc) {
      var row = el('div', { className: 'border rounded p-2 d-flex justify-content-between align-items-center gap-2' });
      row.appendChild(el('div', {}, loc.name + (loc.isActive ? '' : ' [DISABLED]')));
      var actions = el('div', { className: 'd-flex gap-1' });
      var editBtn = el('button', { type: 'button', className: 'btn btn-sm btn-outline-primary' }, 'Rename');
      editBtn.addEventListener('click', async function () {
        var name = window.prompt('New location name:', loc.name);
        if (!name) return;
        try {
          await api('/api/admin/locations/' + loc._id, { method: 'PUT', body: { name: name.trim() } });
          notify('Location renamed.');
          loadTripsAndRefs();
        } catch (err) { notify(err.message, 'danger'); }
      });
      actions.appendChild(editBtn);

      var toggleBtn = el('button', { type: 'button', className: 'btn btn-sm btn-outline-secondary' }, loc.isActive ? 'Disable' : 'Enable');
      toggleBtn.addEventListener('click', async function () {
        try {
          await api('/api/admin/locations/' + loc._id, { method: 'PUT', body: { isActive: !loc.isActive } });
          notify('Location updated.');
          loadTripsAndRefs();
        } catch (err) { notify(err.message, 'danger'); }
      });
      actions.appendChild(toggleBtn);

      var delBtn = el('button', { type: 'button', className: 'btn btn-sm btn-outline-danger' }, 'Delete');
      delBtn.addEventListener('click', async function () {
        if (!window.confirm('Delete location "' + loc.name + '"?')) return;
        try {
          await api('/api/admin/locations/' + loc._id, { method: 'DELETE' });
          notify('Location deleted.');
          loadTripsAndRefs();
        } catch (err) { notify(err.message, 'danger'); }
      });
      actions.appendChild(delBtn);
      row.appendChild(actions);
      locWrap.appendChild(row);
    });

    var rWrap = document.getElementById('routeLocationsList');
    rWrap.textContent = '';
    routes.forEach(function (r) {
      var row = el('div', { className: 'border rounded p-2' });
      row.appendChild(el('div', { className: 'fw-bold mb-1' }, r.name + ' (' + r.code + ')'));
      var grid = el('div', { className: 'row g-2 align-items-end' });
      var fromCol = el('div', { className: 'col-5' });
      fromCol.appendChild(el('label', { className: 'form-label small mb-0' }, 'From'));
      var fromSel = el('select', { className: 'form-select form-select-sm' });
      var toCol = el('div', { className: 'col-5' });
      toCol.appendChild(el('label', { className: 'form-label small mb-0' }, 'Destination'));
      var toSel = el('select', { className: 'form-select form-select-sm' });
      var saveCol = el('div', { className: 'col-2 d-grid' });
      var saveBtn = el('button', { type: 'button', className: 'btn btn-sm btn-apx-yellow' }, 'Save');

      function fillSelect(sel, current) {
        sel.textContent = '';
        var hasCurrent = locations.some(function (l) { return l.name === current; });
        if (current && !hasCurrent) sel.appendChild(el('option', { value: current }, current + ' [INACTIVE]'));
        locations.forEach(function (l) { sel.appendChild(el('option', { value: l.name }, l.name)); });
        sel.value = current || '';
      }
      fillSelect(fromSel, r.origin);
      fillSelect(toSel, r.destination);

      saveBtn.addEventListener('click', async function () {
        if (!fromSel.value || !toSel.value || fromSel.value === toSel.value) {
          notify('Choose a different From and Destination.', 'warning');
          return;
        }
        try {
          await api('/api/admin/routes/' + r._id, {
            method: 'PUT',
            body: { origin: fromSel.value, destination: toSel.value },
          });
          notify('Route endpoints saved. Homepage search now uses these locations.');
          loadTripsAndRefs();
        } catch (err) { notify(err.message, 'danger'); }
      });

      fromCol.appendChild(fromSel);
      toCol.appendChild(toSel);
      saveCol.appendChild(saveBtn);
      grid.appendChild(fromCol);
      grid.appendChild(toCol);
      grid.appendChild(saveCol);
      row.appendChild(grid);
      rWrap.appendChild(row);
    });
  }

  async function loadTripsAndRefs() {
    var [tRes, rRes, bRes, sRes, lRes] = await Promise.all([
      api('/api/admin/trips'),
      api('/api/admin/routes'),
      api('/api/admin/buses'),
      api('/api/admin/stops'),
      api('/api/admin/locations'),
    ]);
    tripsCache = tRes.trips;

    // Populate dropdowns
    var tripRoute = document.getElementById('tripRouteId');
    var checkinTrip = document.getElementById('checkinTrip');
    var bulkTrip = document.getElementById('bulkTripId');

    tripRoute.textContent = '';
    rRes.routes.forEach(function (r) { tripRoute.appendChild(el('option', { value: r._id }, r.name)); });

    // Single shared bus configuration form
    var bus = bRes.bus || (bRes.buses[0] || null);
    if (bus) {
      document.getElementById('busName').value = bus.name || '';
      document.getElementById('busPlate').value = bus.plateNumber || '';
      document.getElementById('busCount').value = bus.busCount || 1;
      document.getElementById('seatsPerBus').value = bus.seatsPerBus || 45;
    }
    renderAdminGpsMap(bus ? bus.gps : null);
    renderLocationsAndRouteEndpoints(lRes.locations, rRes.routes);

    checkinTrip.textContent = '';
    checkinTrip.appendChild(el('option', { value: '' }, 'Any trip'));
    bulkTrip.textContent = '';
    tripsCache.forEach(function (t) {
      var lbl = (t.routeId ? t.routeId.name : '') + ' — ' + t.departureDate + ' ' + t.departureTime;
      checkinTrip.appendChild(el('option', { value: t._id }, lbl));
      bulkTrip.appendChild(el('option', { value: t._id }, lbl));
    });

    // Trips list
    var tWrap = document.getElementById('tripsTable');
    tWrap.textContent = '';
    tripsCache.forEach(function (t) {
      var row = el('div', { className: 'border rounded p-2 d-flex justify-content-between align-items-center gap-2 small' });
      var info = el('div');
      info.appendChild(el('strong', { style: 'color:#060B5B;' }, (t.routeId ? t.routeId.name : '') + ' • ' + t.departureDate + ' ' + t.departureTime));
      info.appendChild(el('div', { className: 'text-muted' }, t.fareFormatted + ' • Paid: ' + t.bookedCount + ' / Held: ' + t.heldCount + ' / Available: ' + t.remainingPlaces + ' / Cap: ' + t.capacity + ' • ' + t.status.toUpperCase()));
      row.appendChild(info);
      var btn = el('button', { type: 'button', className: 'btn btn-sm btn-apx-yellow' }, 'Map');
      btn.addEventListener('click', function () { loadTripMapAndManifest(t._id); });
      row.appendChild(btn);
      tWrap.appendChild(row);
    });

    // Stops / Routes / Buses lists
    var sWrap = document.getElementById('stopsList');
    sWrap.textContent = '';
    sRes.stops.forEach(function (s) {
      sWrap.appendChild(el('div', { className: 'border rounded p-2' }, s.defaultOrder + '. ' + s.name + (s.landmark ? ' — ' + s.landmark : '') + (s.isActive ? '' : ' [DISABLED]')));
    });

    var rWrap = document.getElementById('routesList');
    rWrap.textContent = '';
    rRes.routes.forEach(function (r) {
      rWrap.appendChild(el('div', { className: 'border rounded p-2' }, r.name + ' (' + r.code + ') — ' + r.stops.length + ' stops'));
    });

    var bWrap = document.getElementById('busesList');
    bWrap.textContent = '';
    if (bus) {
      bWrap.appendChild(el(
        'div',
        { className: 'border rounded p-2' },
        bus.name + ' (' + (bus.plateNumber || 'No plate') + ') — ' +
        bus.busCount + ' bus' + (bus.busCount === 1 ? '' : 'es') + ' × ' + bus.seatsPerBus +
        ' seats = ' + bus.capacity + ' total seats • Held: ' + (bus.heldCount || 0) +
        ' • Booked: ' + (bus.bookedCount || 0) + ' • Available: ' + bus.remainingSeats
      ));
    }
  }

  async function loadTripMapAndManifest(tripId) {
    var [mapRes, manRes] = await Promise.all([
      api('/api/admin/trips/' + tripId + '/seat-map'),
      api('/api/admin/trips/' + tripId + '/manifest'),
    ]);
    document.getElementById('liveMapTitle').textContent =
      mapRes.trip.routeName + ' — ' + mapRes.trip.departureDate + ' ' + mapRes.trip.departureTime;

    var links = document.getElementById('manifestLinks');
    links.classList.remove('d-none');
    links.textContent = '';
    links.appendChild(el('a', { href: '/api/admin/trips/' + tripId + '/manifest?format=csv', className: 'btn btn-sm btn-outline-primary' }, 'CSV'));
    links.appendChild(el('a', { href: '/api/admin/trips/' + tripId + '/manifest?format=pdf', className: 'btn btn-sm btn-apx-navy' }, 'PDF'));

    var grid = document.getElementById('adminSeatGrid');
    grid.textContent = '';
    grid.style.gridTemplateColumns = 'repeat(' + mapRes.layout.cols + ', 48px)';
    var map = {};
    mapRes.layout.cells.forEach(function (c) { map[c.row + ':' + c.col] = c; });
    for (var r = 0; r < mapRes.layout.rows; r += 1) {
      for (var c = 0; c < mapRes.layout.cols; c += 1) {
        var cell = map[r + ':' + c];
        if (!cell || cell.type === 'empty' || cell.type === 'aisle') {
          grid.appendChild(el('div', { className: 'seat-meta' }, ''));
        } else if (cell.type === 'driver' || cell.type === 'door') {
          grid.appendChild(el('div', { className: 'seat-meta ' + cell.type }, cell.type.toUpperCase().slice(0, 3)));
        } else {
          var occ = cell.occupant;
          var btn = el('div', {
            className: 'seat-btn ' + (occ ? (occ.checkedInAt ? 'selected' : 'taken') : ''),
            title: occ ? (occ.passengerName + ' (' + occ.ticketNumber + ')') : 'Free',
          }, cell.label);
          grid.appendChild(btn);
        }
      }
    }

    var mBox = document.getElementById('adminManifestBox');
    mBox.textContent = '';
    mBox.appendChild(el('div', { className: 'fw-bold mb-2' }, 'Manifest: ' + manRes.totalPassengers + ' passenger(s), ' + manRes.checkedInCount + ' checked in'));
    manRes.groups.forEach(function (g) {
      mBox.appendChild(el('div', { className: 'bg-warning-subtle px-2 py-1 fw-bold rounded mt-2' }, 'Pickup: ' + g.pickupName + ' (' + g.passengers.length + ')'));
      g.passengers.forEach(function (p) {
        var pLine = 'Seat ' + p.seatLabel + ' • ' + p.ticketNumber + ' • ' + p.passengerName + ' (' + p.phoneE164 + ') → ' + p.dropoffName + (p.checkedInAt ? ' [BOARDED]' : '');
        if (p.emergencyContact && p.emergencyContact.name) {
          pLine += ' • Emergency: ' + p.emergencyContact.name + ' (' + p.emergencyContact.phone + (p.emergencyContact.relationship ? ', ' + p.emergencyContact.relationship : '') + ')';
        }
        mBox.appendChild(el('div', { className: 'border-bottom py-1' }, pLine));
      });
    });
  }

  async function loadBookings() {
    var q = document.getElementById('bookingSearch').value.trim();
    var st = document.getElementById('bookingStatusFilter').value;
    var params = new URLSearchParams();
    if (q) params.set('q', q);
    if (st) params.set('status', st);
    var res = await api('/api/admin/bookings?' + params.toString());
    var wrap = document.getElementById('bookingsList');
    wrap.textContent = '';
    if (res.bookings.length === 0) {
      wrap.appendChild(el('div', { className: 'text-muted small' }, 'No bookings found.'));
      return;
    }
    res.bookings.forEach(function (b) {
      var card = el('div', { className: 'border rounded p-2 d-flex justify-content-between align-items-center flex-wrap gap-2 small' });
      var info = el('div');
      info.appendChild(el('strong', { style: 'color:#060B5B;' }, b.bookingRef + ' • ' + b.contactName + ' (' + b.phoneE164 + ')'));
      info.appendChild(el('div', { className: 'text-muted' }, (b.routeId ? b.routeId.name : '') + ' • ' + (b.tripId ? b.tripId.departureDate + ' ' + b.tripId.departureTime : '') + ' • ' + b.seatCount + ' seat(s) • ' + b.totalFormatted + ' • ' + b.status.toUpperCase()));
      if (b.emergencyContact && b.emergencyContact.name) {
        info.appendChild(el('div', { className: 'text-muted small' }, 'Emergency: ' + b.emergencyContact.name + ' — ' + b.emergencyContact.phone + (b.emergencyContact.relationship ? ' (' + b.emergencyContact.relationship + ')' : '')));
      }
      card.appendChild(info);

      var actions = el('div', { className: 'd-flex gap-1' });
      if (role === 'owner' && (b.status === 'reserved' || b.status === 'pending_payment' || b.status === 'expired')) {
        var mpBtn = el('button', { type: 'button', className: 'btn btn-sm btn-success' }, 'Mark Paid');
        mpBtn.addEventListener('click', async function () {
          var reason = window.prompt('Owner recorded reason for marking ' + b.bookingRef + ' as paid (required):');
          if (!reason) return;
          try {
            await api('/api/admin/bookings/' + b._id + '/mark-paid', { method: 'POST', body: { reason: reason } });
            notify('Marked ' + b.bookingRef + ' as paid.');
            loadBookings(); loadOverview();
          } catch (err) { notify(err.message, 'danger'); }
        });
        actions.appendChild(mpBtn);
      }
      if (['paid', 'reserved', 'pending_payment'].includes(b.status)) {
        var cancelBtn = el('button', { type: 'button', className: 'btn btn-sm btn-outline-danger' }, 'Cancel');
        cancelBtn.addEventListener('click', async function () {
          var reason = window.prompt('Reason for cancelling ' + b.bookingRef + ':');
          if (!reason) return;
          try {
            await api('/api/admin/bookings/' + b._id + '/cancel', { method: 'POST', body: { reason: reason } });
            notify('Cancelled ' + b.bookingRef + '.');
            loadBookings(); loadOverview();
          } catch (err) { notify(err.message, 'danger'); }
        });
        actions.appendChild(cancelBtn);
      }
      card.appendChild(actions);
      wrap.appendChild(card);
    });
  }

  async function loadAttention() {
    var res = await api('/api/admin/payments/attention');
    var wrap = document.getElementById('attentionList');
    wrap.textContent = '';
    if (res.payments.length === 0) {
      wrap.appendChild(el('div', { className: 'text-muted' }, 'No payments currently flagged for attention.'));
      return;
    }
    res.payments.forEach(function (p) {
      var row = el('div', { className: 'border rounded p-2 d-flex justify-content-between align-items-center gap-2' });
      var info = el('div');
      info.appendChild(el('strong', {}, p.reference + ' — ' + p.status.toUpperCase()));
      info.appendChild(el('div', { className: 'text-muted' }, p.attentionReason + (p.attentionResolvedAt ? ' [RESOLVED]' : '')));
      row.appendChild(info);
      if (!p.attentionResolvedAt) {
        var btn = el('button', { type: 'button', className: 'btn btn-sm btn-apx-navy' }, 'Resolve');
        btn.addEventListener('click', async function () {
          var note = window.prompt('Resolution note:');
          if (!note) return;
          var refund = window.confirm('Mark this payment as REFUNDED?');
          await api('/api/admin/payments/' + p._id + '/resolve', { method: 'POST', body: { note: note, markRefunded: refund } });
          notify('Payment resolved.');
          loadAttention(); loadOverview();
        });
        row.appendChild(btn);
      }
      wrap.appendChild(row);
    });
  }

  async function loadSmsLogs() {
    var res = await api('/api/admin/sms-logs');
    var wrap = document.getElementById('smsLogsList');
    wrap.textContent = '';
    res.logs.forEach(function (l) {
      var row = el('div', { className: 'border rounded p-2 d-flex justify-content-between align-items-start gap-2' });
      var info = el('div');
      info.appendChild(el('strong', {}, l.type + ' • ' + l.recipientE164 + ' [' + l.status.toUpperCase() + ']'));
      info.appendChild(el('div', { className: 'text-muted' }, l.body));
      row.appendChild(info);
      if (l.status === 'failed' && l.type !== 'otp_verification') {
        var retryBtn = el('button', { type: 'button', className: 'btn btn-sm btn-outline-primary' }, 'Retry');
        retryBtn.addEventListener('click', async function () {
          await api('/api/admin/sms-logs/' + l._id + '/retry', { method: 'POST' });
          notify('Retry attempted.');
          loadSmsLogs();
        });
        row.appendChild(retryBtn);
      }
      wrap.appendChild(row);
    });
  }

  async function loadReportsAndAudit() {
    var [rep, aud] = await Promise.all([api('/api/admin/reports/summary'), api('/api/admin/audit-logs')]);
    var rWrap = document.getElementById('reportSummary');
    rWrap.textContent = '';
    rWrap.appendChild(el('div', { className: 'fw-bold mb-2' }, 'Total Revenue: ' + rep.totalRevenueFormatted + ' • Overall Occupancy: ' + rep.overallOccupancyPct + '% (' + rep.totalBooked + '/' + rep.totalCapacity + ')'));
    rep.byTrip.forEach(function (t) {
      rWrap.appendChild(el('div', { className: 'border-bottom py-1' }, t.routeName + ' ' + t.departureDate + ' ' + t.departureTime + ' — ' + t.bookedCount + '/' + t.capacity + ' (' + t.occupancyPct + '%) — ' + t.revenueFormatted));
    });

    var aWrap = document.getElementById('auditLogsList');
    aWrap.textContent = '';
    aud.logs.forEach(function (l) {
      aWrap.appendChild(el('div', { className: 'border-bottom py-1' }, l.action + ' by ' + l.actorEmail + ' (' + l.actorRole + ')' + (l.reason ? ' — ' + l.reason : '')));
    });
  }

  async function loadSettings() {
    var res = await api('/api/admin/settings');
    var s = res.settings;
    if (!s) return;
    document.getElementById('setHoldMin').value = s.checkoutHoldMinutes;
    document.getElementById('setResHrs').value = s.reservationHours;
    document.getElementById('setMaxSeats').value = s.maxSeatsPerBooking;
    document.getElementById('setSeatCutoff').value = s.defaultSeatCutoffMinutes;
    document.getElementById('setBookClose').value = s.defaultBookingCloseMinutes;
    document.getElementById('setSenderId').value = s.senderId;
    document.getElementById('setPerks').value = s.freePerksText;
    document.getElementById('setContacts').value = JSON.stringify(s.supportContacts || [], null, 2);

    if (role === 'owner') {
      var uRes = await api('/api/admin/users');
      var uWrap = document.getElementById('usersList');
      uWrap.textContent = '';
      uRes.users.forEach(function (u) {
        uWrap.appendChild(el('div', { className: 'border rounded p-2' }, u.name + ' (' + u.email + ') — ' + u.role.toUpperCase()));
      });
    }
  }

  // Forms
  document.getElementById('checkinBtn').addEventListener('click', async function () {
    var box = document.getElementById('checkinResult');
    box.className = 'mt-3';
    try {
      var res = await api('/api/admin/checkin/verify', {
        method: 'POST',
        body: {
          qrToken: document.getElementById('checkinQr').value.trim(),
          ticketNumber: document.getElementById('checkinTicketNo').value.trim(),
          tripId: document.getElementById('checkinTrip').value,
        },
      });
      box.className = 'alert alert-success mt-3';
      box.textContent = 'VALID — CHECKED IN: ' + res.ticket.ticketNumber + ' | ' + res.ticket.passengerName + ' | Seat ' + res.ticket.seatLabel + ' (' + res.ticket.pickup + ' → ' + res.ticket.dropoff + ')';
      document.getElementById('checkinQr').value = '';
      document.getElementById('checkinTicketNo').value = '';
    } catch (err) {
      box.className = 'alert alert-danger mt-3';
      box.textContent = 'REJECTED: ' + err.message;
    }
  });

  document.getElementById('createTripForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      await api('/api/admin/trips', {
        method: 'POST',
        body: {
          routeId: document.getElementById('tripRouteId').value,
          departureDate: document.getElementById('tripDate').value,
          departureTime: document.getElementById('tripTime').value,
          fareGhs: document.getElementById('tripFare').value,
        },
      });
      notify('Trip created.');
      loadTripsAndRefs();
    } catch (err) { notify(err.message, 'danger'); }
  });

  document.getElementById('busForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      var res = await api('/api/admin/buses', {
        method: 'POST',
        body: {
          name: document.getElementById('busName').value,
          plateNumber: document.getElementById('busPlate').value,
          busCount: Number(document.getElementById('busCount').value),
          seatsPerBus: Number(document.getElementById('seatsPerBus').value),
        },
      });
      notify('Bus configuration saved. Total capacity: ' + res.bus.capacity + ' seats (' + res.bus.remainingSeats + ' available).');
      loadTripsAndRefs();
    } catch (err) { notify(err.message, 'danger'); }
  });

  document.getElementById('createStopForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      await api('/api/admin/stops', {
        method: 'POST',
        body: {
          name: document.getElementById('stopName').value,
          landmark: document.getElementById('stopLandmark').value,
          defaultOrder: Number(document.getElementById('stopOrder').value || 0),
        },
      });
      notify('Stop added.');
      e.target.reset();
      loadTripsAndRefs();
    } catch (err) { notify(err.message, 'danger'); }
  });

  document.getElementById('createLocationForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      await api('/api/admin/locations', {
        method: 'POST',
        body: {
          name: document.getElementById('locationName').value,
          order: Number(document.getElementById('locationOrder').value || 0),
        },
      });
      notify('Location added to From / Destination dropdowns.');
      e.target.reset();
      loadTripsAndRefs();
    } catch (err) { notify(err.message, 'danger'); }
  });

  document.getElementById('gpsForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      var res = await api('/api/admin/buses/gps', {
        method: 'PUT',
        body: {
          lat: Number(document.getElementById('gpsLat').value),
          lng: Number(document.getElementById('gpsLng').value),
        },
      });
      notify('Bus GPS location updated.');
      renderAdminGpsMap(res.gps);
    } catch (err) { notify(err.message, 'danger'); }
  });

  document.getElementById('gpsLocateBtn').addEventListener('click', function () {
    if (!navigator.geolocation) {
      notify('Geolocation is not supported by this browser.', 'warning');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      function (pos) {
        document.getElementById('gpsLat').value = pos.coords.latitude.toFixed(6);
        document.getElementById('gpsLng').value = pos.coords.longitude.toFixed(6);
        notify('Coordinates filled. Click "Update Bus Location" to save.');
      },
      function () { notify('Could not get your location. Enter coordinates manually.', 'warning'); },
      { enableHighAccuracy: true, timeout: 10000 }
    );
  });

  document.getElementById('bulkSmsForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      var res = await api('/api/admin/trips/' + document.getElementById('bulkTripId').value + '/bulk-sms', {
        method: 'POST',
        body: {
          audience: document.getElementById('bulkAudience').value,
          message: document.getElementById('bulkMessage').value,
        },
      });
      notify('Bulk SMS sent to ' + res.sent + ' passenger(s).');
      e.target.reset();
      loadSmsLogs();
    } catch (err) { notify(err.message, 'danger'); }
  });

  document.getElementById('settingsForm').addEventListener('submit', async function (e) {
    e.preventDefault();
    try {
      await api('/api/admin/settings', {
        method: 'PUT',
        body: {
          checkoutHoldMinutes: Number(document.getElementById('setHoldMin').value),
          reservationHours: Number(document.getElementById('setResHrs').value),
          maxSeatsPerBooking: Number(document.getElementById('setMaxSeats').value),
          defaultSeatCutoffMinutes: Number(document.getElementById('setSeatCutoff').value),
          defaultBookingCloseMinutes: Number(document.getElementById('setBookClose').value),
          senderId: document.getElementById('setSenderId').value,
          freePerksText: document.getElementById('setPerks').value,
          supportContacts: JSON.parse(document.getElementById('setContacts').value),
        },
      });
      notify('Settings saved.');
    } catch (err) { notify(err.message, 'danger'); }
  });

  var staffForm = document.getElementById('createStaffForm');
  if (staffForm) {
    staffForm.addEventListener('submit', async function (e) {
      e.preventDefault();
      try {
        await api('/api/admin/users', {
          method: 'POST',
          body: {
            name: document.getElementById('staffName').value,
            email: document.getElementById('staffEmail').value,
            password: document.getElementById('staffPass').value,
            role: document.getElementById('staffRole').value,
          },
        });
        notify('User created.');
        staffForm.reset();
        loadSettings();
      } catch (err) { notify(err.message, 'danger'); }
    });
  }

  document.getElementById('bookingSearchBtn').addEventListener('click', loadBookings);

  Promise.all([loadOverview(), loadTripsAndRefs(), loadBookings(), loadAttention(), loadSmsLogs(), loadReportsAndAudit(), loadSettings()])
    .catch(function (err) { notify(err.message, 'danger'); });
});
