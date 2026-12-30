document.addEventListener('DOMContentLoaded', function () {
  var form = document.getElementById('tripSearchForm');
  var fromSelect = document.getElementById('fromSelect');
  var destinationSelect = document.getElementById('destinationSelect');
  var dateInput = document.getElementById('dateInput');
  var searchPrompt = document.getElementById('searchPrompt');
  var searchResults = document.getElementById('searchResults');
  var tripsList = document.getElementById('tripsList');
  var tripsLoading = document.getElementById('tripsLoading');
  var tripsEmpty = document.getElementById('tripsEmpty');
  var tripCount = document.getElementById('tripCount');
  var alertBox = document.getElementById('searchAlert');
  var clearBtn = document.getElementById('clearFiltersBtn');

  var el = window.Apex.el;

  function renderTrips(trips, from, destination, options) {
    var opts = options || {};
    tripsList.textContent = '';
    if (!trips || trips.length === 0) {
      tripsEmpty.classList.remove('d-none');
      tripCount.textContent = '0 trips';
      return;
    }
    tripsEmpty.classList.add('d-none');
    var total = typeof opts.totalCount === 'number' ? opts.totalCount : trips.length;
    if (opts.limitApplied && total > trips.length) {
      tripCount.textContent = 'Showing ' + trips.length + ' of ' + total + ' upcoming trips';
    } else {
      tripCount.textContent = trips.length + (trips.length === 1 ? ' trip available' : ' trips available');
    }

    trips.forEach(function (trip) {
      var col = el('div', { className: 'col-md-6' });
      var card = el('div', { className: 'apx-card apx-trip-card p-3 h-100 d-flex flex-column justify-content-between' });

      var top = el('div');
      var headerRow = el('div', { className: 'd-flex justify-content-between align-items-start gap-2 mb-2' });
      headerRow.appendChild(el('h3', { className: 'h5 fw-bold mb-0', style: 'color:#060B5B;' }, (trip.origin || '') + ' → ' + (trip.destination || '')));
      headerRow.appendChild(el('span', { className: 'apx-price' }, trip.fareFormatted));
      top.appendChild(headerRow);

      var dtLine = el('p', { className: 'mb-1 fw-semibold' }, trip.departureDate + '  •  ' + trip.departureTime + ' GMT');
      top.appendChild(dtLine);

      var stopNames = (trip.stops || []).map(function (s) { return s.name; }).join(' → ');
      top.appendChild(el('p', { className: 'small text-muted mb-2' }, stopNames));

      if (trip.delayNote) {
        top.appendChild(el('div', { className: 'small text-warning-emphasis bg-warning-subtle rounded px-2 py-1 mb-2' }, trip.delayNote));
      }

      var bottom = el('div', { className: 'd-flex justify-content-between align-items-center pt-2 border-top mt-2 gap-2' });
      var seatsText = trip.remainingPlaces > 0
        ? trip.remainingPlaces + ' of ' + trip.capacity + ' places left'
        : 'Sold out';
      var badgeClass = trip.remainingPlaces > 5 ? 'text-success fw-bold small' : (trip.remainingPlaces > 0 ? 'text-warning-emphasis fw-bold small' : 'text-danger fw-bold small');
      bottom.appendChild(el('span', { className: badgeClass }, seatsText));

      if (trip.bookingOpen) {
        var bookParams = new URLSearchParams();
        if (from) bookParams.set('from', from);
        if (destination) bookParams.set('destination', destination);
        var qs = bookParams.toString();
        bottom.appendChild(el('a', {
          href: '/book/' + encodeURIComponent(trip._id) + (qs ? '?' + qs : ''),
          className: 'btn btn-apx-yellow btn-sm px-3',
        }, 'Book / Reserve'));
      } else {
        bottom.appendChild(el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm px-3',
          disabled: true,
        }, trip.remainingPlaces === 0 ? 'Full' : 'Closed'));
      }

      card.appendChild(top);
      card.appendChild(bottom);
      col.appendChild(card);
      tripsList.appendChild(col);
    });
  }

  async function loadTrips() {
    var from = fromSelect.value.trim();
    var destination = destinationSelect.value.trim();

    if (from && destination && from.toLowerCase() === destination.toLowerCase()) {
      window.Apex.showAlert(alertBox, 'From and Destination must be different.', 'warning');
      return;
    }

    window.Apex.hideAlert(alertBox);
    searchPrompt.classList.add('d-none');
    searchResults.classList.remove('d-none');
    tripsLoading.classList.remove('d-none');
    tripsEmpty.classList.add('d-none');
    tripsList.textContent = '';

    var params = new URLSearchParams();
    if (from) params.set('from', from);
    if (destination) params.set('destination', destination);
    if (dateInput.value) params.set('date', dateInput.value);

    try {
      var qs = params.toString();
      var data = await window.Apex.apiFetch('/api/trips' + (qs ? '?' + qs : ''));
      renderTrips(data.trips, from, destination, {
        limitApplied: data.limitApplied,
        totalCount: data.totalCount,
      });
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
    } finally {
      tripsLoading.classList.add('d-none');
    }
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    loadTrips();
  });

  clearBtn.addEventListener('click', function () {
    fromSelect.value = '';
    destinationSelect.value = '';
    dateInput.value = '';
    window.Apex.hideAlert(alertBox);
    searchResults.classList.add('d-none');
    searchPrompt.classList.remove('d-none');
  });
});
