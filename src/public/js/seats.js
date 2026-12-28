document.addEventListener('DOMContentLoaded', function () {
  var root = document.getElementById('seatsApp');
  if (!root) return;

  var token = root.dataset.token;
  var state = JSON.parse(root.dataset.initial || '{}');
  var gridEl = document.getElementById('seatGrid');
  var assignmentsEl = document.getElementById('ticketAssignments');
  var confirmBtn = document.getElementById('confirmSeatsBtn');
  var doneBox = document.getElementById('doneTicketsBox');
  var alertBox = document.getElementById('seatAlert');
  var el = window.Apex.el;

  // Map ticketId -> { seatLabel, passengerName }
  var picks = {};
  (state.tickets || []).forEach(function (t) {
    picks[t._id] = {
      seatLabel: t.seatLabel || '',
      passengerName: t.passengerName || '',
    };
  });

  var activeTicketId = null;
  function pickNextUnassigned() {
    var unassigned = (state.tickets || []).find(function (t) {
      return !t.seatLabel && (!picks[t._id] || !picks[t._id].seatLabel);
    });
    activeTicketId = unassigned ? unassigned._id : null;
  }

  function seatOwner(label) {
    var ids = Object.keys(picks);
    for (var i = 0; i < ids.length; i += 1) {
      if (picks[ids[i]].seatLabel === label) return ids[i];
    }
    return null;
  }

  function renderGrid() {
    gridEl.textContent = '';
    var cols = state.layout.cols;
    gridEl.style.gridTemplateColumns = 'repeat(' + cols + ', 48px)';

    var cellMap = {};
    state.layout.cells.forEach(function (c) {
      cellMap[c.row + ':' + c.col] = c;
    });

    for (var r = 0; r < state.layout.rows; r += 1) {
      for (var c = 0; c < cols; c += 1) {
        var cell = cellMap[r + ':' + c];
        if (!cell || cell.type === 'empty' || cell.type === 'aisle') {
          gridEl.appendChild(el('div', { className: 'seat-meta' }, ''));
          continue;
        }
        if (cell.type === 'driver') {
          gridEl.appendChild(el('div', { className: 'seat-meta driver' }, 'DRV'));
          continue;
        }
        if (cell.type === 'door') {
          gridEl.appendChild(el('div', { className: 'seat-meta door' }, 'DOOR'));
          continue;
        }
        if (cell.type === 'blocked') {
          gridEl.appendChild(el('div', { className: 'seat-meta' }, 'X'));
          continue;
        }

        var ownerId = seatOwner(cell.label);
        var isTaken = cell.state === 'taken';
        var isMineLocked = cell.state === 'mine';
        var isSelected = Boolean(ownerId);

        var btnClass = 'seat-btn';
        if (isTaken) btnClass += ' taken';
        else if (isMineLocked) btnClass += ' mine';
        else if (isSelected) btnClass += ' selected';

        var btn = el('button', {
          type: 'button',
          className: btnClass,
          disabled: isTaken || isMineLocked || state.booking.allAssigned,
          'aria-label': 'Seat ' + cell.label + (isTaken ? ' taken' : (isSelected ? ' selected' : ' available')),
        }, cell.label);

        (function (label) {
          btn.addEventListener('click', function () {
            if (state.booking.allAssigned) return;
            var currentOwner = seatOwner(label);
            if (currentOwner) {
              // Toggle off
              picks[currentOwner].seatLabel = '';
              activeTicketId = currentOwner;
            } else {
              if (!activeTicketId) pickNextUnassigned();
              if (!activeTicketId) {
                var firstEditable = state.tickets.find(function (t) { return !t.seatLabel; });
                if (firstEditable) activeTicketId = firstEditable._id;
              }
              if (activeTicketId) {
                picks[activeTicketId].seatLabel = label;
                pickNextUnassigned();
              }
            }
            renderAll();
          });
        })(cell.label);

        gridEl.appendChild(btn);
      }
    }
  }

  function renderAssignments() {
    assignmentsEl.textContent = '';
    (state.tickets || []).forEach(function (t, idx) {
      var pick = picks[t._id] || { seatLabel: '', passengerName: t.passengerName };
      var isActive = activeTicketId === t._id && !t.seatLabel;

      var card = el('div', {
        className: 'border rounded p-3 ' + (isActive ? 'border-primary border-2 bg-light' : ''),
      });
      var top = el('div', { className: 'd-flex justify-content-between align-items-center mb-2' });
      top.appendChild(el('strong', { className: 'small', style: 'color:#060B5B;' }, 'Passenger ' + (idx + 1) + ' • ' + t.ticketNumber));
      var seatBadge = el('span', {
        className: 'badge ' + (pick.seatLabel ? 'text-bg-warning' : 'text-bg-secondary'),
      }, pick.seatLabel ? ('Seat ' + pick.seatLabel) : 'Tap a seat');
      top.appendChild(seatBadge);
      card.appendChild(top);

      if (!t.seatLabel) {
        var nameInput = el('input', {
          type: 'text',
          className: 'form-control form-control-sm',
          placeholder: 'Passenger full name',
          value: pick.passengerName,
          'aria-label': 'Passenger ' + (idx + 1) + ' full name',
        });
        nameInput.addEventListener('input', function () {
          picks[t._id].passengerName = nameInput.value;
        });
        nameInput.addEventListener('focus', function () {
          activeTicketId = t._id;
        });
        card.appendChild(nameInput);
      } else {
        card.appendChild(el('div', { className: 'small fw-semibold' }, t.passengerName + ' (Seat locked)'));
      }

      assignmentsEl.appendChild(card);
    });

    if (state.booking.allAssigned) {
      confirmBtn.classList.add('d-none');
      window.Apex.showAlert(
        alertBox,
        'Your seat(s) are already assigned. Check your SMS for your ticket link or open My Bookings.',
        'success'
      );
    } else {
      var allPicked = state.tickets.every(function (t) {
        return Boolean(t.seatLabel || (picks[t._id] && picks[t._id].seatLabel));
      });
      confirmBtn.disabled = !allPicked;
    }
  }

  function renderAll() {
    renderGrid();
    renderAssignments();
  }

  async function reloadMap() {
    var fresh = await window.Apex.apiFetch('/api/seats/' + encodeURIComponent(token) + '/map');
    state = fresh;
    picks = {};
    state.tickets.forEach(function (t) {
      picks[t._id] = { seatLabel: t.seatLabel || '', passengerName: t.passengerName || '' };
    });
    pickNextUnassigned();
    renderAll();
  }

  confirmBtn.addEventListener('click', async function () {
    window.Apex.hideAlert(alertBox);
    var selections = state.tickets
      .filter(function (t) { return !t.seatLabel; })
      .map(function (t) {
        return {
          ticketId: t._id,
          seatLabel: picks[t._id].seatLabel,
          passengerName: picks[t._id].passengerName.trim(),
        };
      });

    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Assigning seats...';
    try {
      var res = await window.Apex.apiFetch('/api/seats/' + encodeURIComponent(token) + '/select', {
        method: 'POST',
        body: { selections: selections },
      });

      window.Apex.showAlert(alertBox, 'Seat(s) confirmed! Your ticket has been sent by SMS.', 'success');
      confirmBtn.classList.add('d-none');
      doneBox.classList.remove('d-none');
      doneBox.textContent = '';

      res.tickets.forEach(function (t) {
        var row = el('div', { className: 'd-flex justify-content-between align-items-center gap-2 mb-2 p-2 bg-light rounded' });
        row.appendChild(el('strong', { className: 'small' }, t.ticketNumber + ' (Seat ' + t.seatLabel + ')'));
        var btns = el('div', { className: 'd-flex gap-2' });
        btns.appendChild(el('a', { href: t.viewUrl, className: 'btn btn-sm btn-apx-navy' }, 'View'));
        btns.appendChild(el('a', { href: t.pdfUrl, className: 'btn btn-sm btn-apx-yellow' }, 'PDF'));
        row.appendChild(btns);
        doneBox.appendChild(row);
      });

      await reloadMap();
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
      confirmBtn.textContent = 'Confirm Seat Selection & Issue Ticket';
      await reloadMap();
    }
  });

  pickNextUnassigned();
  renderAll();
});
