document.addEventListener('DOMContentLoaded', function () {
  var root = document.getElementById('bookingApp');
  if (!root) return;

  var tripId = root.dataset.tripId;
  var farePesewas = Number(root.dataset.farePesewas);
  var stops = JSON.parse(root.dataset.stops || '[]');

  var pickupSelect = document.getElementById('pickupSelect');
  var dropoffSelect = document.getElementById('dropoffSelect');
  var seatCountSelect = document.getElementById('seatCountSelect');
  var summarySeats = document.getElementById('summarySeats');
  var summaryPlural = document.getElementById('summaryPlural');
  var summaryTotal = document.getElementById('summaryTotal');

  var contactName = document.getElementById('contactName');
  var emailInput = document.getElementById('emailInput');
  var emergencyName = document.getElementById('emergencyName');
  var emergencyPhone = document.getElementById('emergencyPhone');
  var emergencyRelationship = document.getElementById('emergencyRelationship');
  var phoneInput = document.getElementById('phoneInput');
  var sendOtpBtn = document.getElementById('sendOtpBtn');
  var otpSection = document.getElementById('otpSection');
  var otpCodeInput = document.getElementById('otpCodeInput');
  var verifyOtpBtn = document.getElementById('verifyOtpBtn');
  var devOtpHint = document.getElementById('devOtpHint');
  var phoneVerifiedBadge = document.getElementById('phoneVerifiedBadge');

  var payNowBtn = document.getElementById('payNowBtn');
  var reserveBtn = document.getElementById('reserveBtn');
  var alertBox = document.getElementById('bookAlert');

  var el = window.Apex.el;
  var phoneVerified = false;

  function formatPesewas(p) {
    var cedis = Math.floor(p / 100);
    var rem = String(p % 100).padStart(2, '0');
    return '₵' + cedis.toLocaleString('en-US') + '.' + rem;
  }

  function populatePickups() {
    pickupSelect.textContent = '';
    stops.filter(function (s) { return s.canPickup; }).forEach(function (s) {
      var label = s.name + (s.landmark ? ' (' + s.landmark + ')' : '');
      pickupSelect.appendChild(el('option', { value: s.stopId, 'data-order': String(s.order) }, label));
    });
    populateDropoffs();
  }

  function populateDropoffs() {
    var selectedPickup = stops.find(function (s) { return s.stopId === pickupSelect.value; });
    var minOrder = selectedPickup ? selectedPickup.order : -1;
    dropoffSelect.textContent = '';
    var valid = stops.filter(function (s) { return s.canDropoff && s.order > minOrder; });
    valid.forEach(function (s) {
      var label = s.name + (s.landmark ? ' (' + s.landmark + ')' : '');
      dropoffSelect.appendChild(el('option', { value: s.stopId }, label));
    });
    if (valid.length > 0) {
      dropoffSelect.value = valid[valid.length - 1].stopId;
    }
  }

  function updateSummary() {
    var qty = Number(seatCountSelect.value || 1);
    summarySeats.textContent = String(qty);
    summaryPlural.textContent = qty === 1 ? '' : 's';
    summaryTotal.textContent = formatPesewas(qty * farePesewas);
  }

  function setActionsEnabled(enabled) {
    payNowBtn.disabled = !enabled;
    reserveBtn.disabled = !enabled;
  }

  pickupSelect.addEventListener('change', populateDropoffs);
  seatCountSelect.addEventListener('change', updateSummary);

  sendOtpBtn.addEventListener('click', async function () {
    window.Apex.hideAlert(alertBox);
    var phone = phoneInput.value.trim();
    if (!phone) {
      window.Apex.showAlert(alertBox, 'Please enter your Ghana phone number first.', 'warning');
      return;
    }
    sendOtpBtn.disabled = true;
    sendOtpBtn.textContent = 'Sending...';
    try {
      var data = await window.Apex.apiFetch('/api/otp/request', {
        method: 'POST',
        body: { phone: phone, purpose: 'booking' },
      });
      otpSection.classList.remove('d-none');
      otpCodeInput.focus();
      if (data.devOtp) {
        devOtpHint.textContent = 'Development SMS mode — verification code: ' + data.devOtp;
        devOtpHint.classList.remove('d-none');
      } else {
        devOtpHint.classList.add('d-none');
      }
      window.Apex.showAlert(alertBox, 'Verification code sent by SMS.', 'info');
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
    } finally {
      sendOtpBtn.disabled = false;
      sendOtpBtn.textContent = 'Resend Code';
    }
  });

  verifyOtpBtn.addEventListener('click', async function () {
    window.Apex.hideAlert(alertBox);
    var code = otpCodeInput.value.trim();
    if (!/^\d{6}$/.test(code)) {
      window.Apex.showAlert(alertBox, 'Enter the 6-digit code sent to your phone.', 'warning');
      return;
    }
    verifyOtpBtn.disabled = true;
    verifyOtpBtn.textContent = 'Checking...';
    try {
      await window.Apex.apiFetch('/api/otp/verify', {
        method: 'POST',
        body: { phone: phoneInput.value.trim(), purpose: 'booking', code: code },
      });
      phoneVerified = true;
      otpSection.classList.add('d-none');
      phoneVerifiedBadge.classList.remove('d-none');
      phoneInput.readOnly = true;
      sendOtpBtn.disabled = true;
      setActionsEnabled(true);
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
    } finally {
      verifyOtpBtn.disabled = false;
      verifyOtpBtn.textContent = 'Verify Code';
    }
  });

  async function submitBooking(bookingType) {
    window.Apex.hideAlert(alertBox);
    if (!phoneVerified) {
      window.Apex.showAlert(alertBox, 'Verify your phone number first.', 'warning');
      return;
    }
    var name = contactName.value.trim();
    if (name.length < 2) {
      window.Apex.showAlert(alertBox, 'Please enter your full name.', 'warning');
      contactName.focus();
      return;
    }

    var ec = {
      name: emergencyName.value.trim(),
      phone: emergencyPhone.value.trim(),
      relationship: emergencyRelationship.value.trim(),
    };
    if (ec.name || ec.phone || ec.relationship) {
      if (!ec.name || !ec.phone) {
        window.Apex.showAlert(alertBox, 'Please provide both the emergency contact name and phone number.', 'warning');
        (!ec.name ? emergencyName : emergencyPhone).focus();
        return;
      }
    } else {
      ec = null;
    }

    setActionsEnabled(false);
    var activeBtn = bookingType === 'pay_now' ? payNowBtn : reserveBtn;
    var origText = activeBtn.textContent;
    activeBtn.textContent = 'Processing...';

    try {
      var res = await window.Apex.apiFetch('/api/bookings', {
        method: 'POST',
        body: {
          tripId: tripId,
          pickupStopId: pickupSelect.value,
          dropoffStopId: dropoffSelect.value,
          contactName: name,
          email: emailInput.value.trim(),
          emergencyContact: ec,
          seatCount: Number(seatCountSelect.value || 1),
          bookingType: bookingType,
        },
      });

      if (bookingType === 'reservation') {
        window.location.href = res.redirectUrl;
        return;
      }

      // Initialize Paystack checkout strictly on the server
      var payRes = await window.Apex.apiFetch('/api/payments/initialize', {
        method: 'POST',
        body: { accessToken: res.accessToken },
      });
      window.location.href = payRes.payment.authorizationUrl;
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
      setActionsEnabled(true);
      activeBtn.textContent = origText;
    }
  }

  payNowBtn.addEventListener('click', function () { submitBooking('pay_now'); });
  reserveBtn.addEventListener('click', function () { submitBooking('reservation'); });

  function preselectStops() {
    var from = (root.dataset.preselectFrom || '').trim().toLowerCase();
    var dest = (root.dataset.preselectDestination || '').trim().toLowerCase();
    if (from) {
      var pickup = stops.find(function (s) {
        return s.canPickup && s.name.toLowerCase() === from;
      });
      if (pickup) {
        pickupSelect.value = pickup.stopId;
        populateDropoffs();
      }
    }
    if (dest) {
      var selectedPickup = stops.find(function (s) { return s.stopId === pickupSelect.value; });
      var dropoff = stops.find(function (s) {
        return s.canDropoff && s.name.toLowerCase() === dest &&
          (!selectedPickup || s.order > selectedPickup.order);
      });
      if (dropoff) dropoffSelect.value = dropoff.stopId;
    }
  }

  populatePickups();
  preselectStops();
  updateSummary();
});
