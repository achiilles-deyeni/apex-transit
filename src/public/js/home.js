document.addEventListener('DOMContentLoaded', function () {
  var form = document.getElementById('tripSearchForm');
  var routeSelect = document.getElementById('routeSelect');
  var dateInput = document.getElementById('dateInput');
  var tripsList = document.getElementById('tripsList');
  var tripsLoading = document.getElementById('tripsLoading');
  var tripsEmpty = document.getElementById('tripsEmpty');
  var tripCount = document.getElementById('tripCount');
  var alertBox = document.getElementById('searchAlert');
  var clearBtn = document.getElementById('clearFiltersBtn');

  var el = window.Apex.el;

  function renderTrips(trips) {
    tripsList.textContent = '';
    if (!trips || trips.length === 0) {
      tripsEmpty.classList.remove('d-none');
      tripCount.textContent = '0 trips';
      return;
    }
    tripsEmpty.classList.add('d-none');
    tripCount.textContent = trips.length + (trips.length === 1 ? ' trip available' : ' trips available');

    trips.forEach(function (trip) {
      var col = el('div', { className: 'col-md-6' });
      var card = el('div', { className: 'apx-card apx-trip-card p-3 h-100 d-flex flex-column justify-content-between' });

      var top = el('div');
      var headerRow = el('div', { className: 'd-flex justify-content-between align-items-start gap-2 mb-2' });
      headerRow.appendChild(el('h3', { className: 'h5 fw-bold mb-0', style: 'color:#060B5B;' }, trip.routeName));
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
        bottom.appendChild(el('a', {
          href: '/book/' + encodeURIComponent(trip._id),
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
    window.Apex.hideAlert(alertBox);
    tripsLoading.classList.remove('d-none');
    tripsEmpty.classList.add('d-none');
    tripsList.textContent = '';

    var params = new URLSearchParams();
    if (routeSelect.value) params.set('routeId', routeSelect.value);
    if (dateInput.value) params.set('date', dateInput.value);

    try {
      var data = await window.Apex.apiFetch('/api/trips' + (params.toString() ? '?' + params.toString() : ''));
      renderTrips(data.trips);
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
    routeSelect.value = '';
    dateInput.value = '';
    loadTrips();
  });

  loadTrips();
});
