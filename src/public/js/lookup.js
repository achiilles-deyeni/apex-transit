document.addEventListener('DOMContentLoaded', function () {
  var phoneInput = document.getElementById('lookupPhone');
  var sendBtn = document.getElementById('lookupSendBtn');
  var otpBox = document.getElementById('lookupOtpBox');
  var codeInput = document.getElementById('lookupCode');
  var verifyBtn = document.getElementById('lookupVerifyBtn');
  var devHint = document.getElementById('lookupDevHint');
  var results = document.getElementById('lookupResults');
  var alertBox = document.getElementById('lookupAlert');
  var el = window.Apex.el;

  function renderBookings(bookings) {
    results.textContent = '';
    if (!bookings || bookings.length === 0) {
      results.appendChild(el('div', { className: 'apx-card p-4 text-center text-muted' }, 'No bookings found for this phone number.'));
      return;
    }

    bookings.forEach(function (b) {
      var card = el('div', { className: 'apx-card p-3' });
      var head = el('div', { className: 'd-flex justify-content-between align-items-center flex-wrap gap-2 mb-2' });
      head.appendChild(el('strong', { style: 'color:#060B5B;' }, b.bookingRef + ' • ' + b.route));
      head.appendChild(el('span', { className: 'badge text-bg-' + (b.status === 'paid' ? 'success' : (b.status === 'reserved' ? 'warning' : 'secondary')) }, b.status.replace(/_/g, ' ').toUpperCase()));
      card.appendChild(head);

      card.appendChild(el('div', { className: 'small mb-1' }, b.departureDate + ' • ' + b.departureTime + ' GMT • ' + b.pickup + ' → ' + b.dropoff));
      card.appendChild(el('div', { className: 'small text-muted mb-2' }, b.seatCount + ' seat(s) • ' + b.totalFormatted));

      if (b.tickets && b.tickets.length > 0) {
        var tWrap = el('div', { className: 'small border-top pt-2 mt-2' });
        b.tickets.forEach(function (t) {
          tWrap.appendChild(el('div', {}, t.ticketNumber + ' — ' + t.passengerName + ' (Seat: ' + (t.seatLabel || 'Pending') + ')'));
        });
        card.appendChild(tWrap);
      }

      if (b.status === 'reserved') {
        card.appendChild(el('div', { className: 'small text-warning-emphasis mt-2 fw-semibold' }, 'Expires: ' + window.Apex.formatAccraDateTime(b.holdExpiresAt) + ' — open the SMS link sent to your phone to pay.'));
      }
      results.appendChild(card);
    });
  }

  sendBtn.addEventListener('click', async function () {
    window.Apex.hideAlert(alertBox);
    sendBtn.disabled = true;
    sendBtn.textContent = 'Sending...';
    try {
      var data = await window.Apex.apiFetch('/api/otp/request', {
        method: 'POST',
        body: { phone: phoneInput.value.trim(), purpose: 'lookup' },
      });
      otpBox.classList.remove('d-none');
      codeInput.focus();
      if (data.devOtp) {
        devHint.textContent = 'Development SMS mode — verification code: ' + data.devOtp;
        devHint.classList.remove('d-none');
      } else {
        devHint.classList.add('d-none');
      }
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
    } finally {
      sendBtn.disabled = false;
      sendBtn.textContent = 'Resend Code';
    }
  });

  verifyBtn.addEventListener('click', async function () {
    window.Apex.hideAlert(alertBox);
    verifyBtn.disabled = true;
    verifyBtn.textContent = 'Loading...';
    try {
      await window.Apex.apiFetch('/api/otp/verify', {
        method: 'POST',
        body: { phone: phoneInput.value.trim(), purpose: 'lookup', code: codeInput.value.trim() },
      });
      var data = await window.Apex.apiFetch('/api/bookings/mine');
      renderBookings(data.bookings);
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
    } finally {
      verifyBtn.disabled = false;
      verifyBtn.textContent = 'View Bookings';
    }
  });
});
