'use strict';

// Simple 2+2 seating grid (driver + door on row 0, aisle in column 2).
const SEAT_COLUMNS = [0, 1, 3, 4];
const LAYOUT_COLS = 5;

/**
 * Build a seat layout with exactly `totalSeats` selectable seats labelled 1..totalSeats.
 * Used by the single bus that serves all routes.
 */
function buildBusLayout(totalSeats) {
  const count = Number(totalSeats);
  if (!Number.isInteger(count) || count < 1) {
    throw new Error('totalSeats must be a positive integer');
  }

  const seats = [
    { row: 0, col: 0, type: 'driver', label: '' },
    { row: 0, col: 2, type: 'aisle', label: '' },
    { row: 0, col: 4, type: 'door', label: '' },
  ];

  let label = 1;
  let row = 1;
  while (label <= count) {
    for (const col of SEAT_COLUMNS) {
      if (label > count) break;
      seats.push({ row, col, type: 'seat', label: String(label) });
      label += 1;
    }
    if (label <= count) {
      seats.push({ row, col: 2, type: 'aisle', label: '' });
    }
    row += 1;
  }

  return { layoutRows: row, layoutCols: LAYOUT_COLS, seats };
}

module.exports = { buildBusLayout, LAYOUT_COLS, SEAT_COLUMNS };
