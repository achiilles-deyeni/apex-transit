document.addEventListener('DOMContentLoaded', function () {
  var root = document.getElementById('reservationApp');
  if (!root) return;

  var token = root.dataset.token;
  var status = root.dataset.status;
  var expiresAtMs = new Date(root.dataset.expiresAt).getTime();
  var timerEl = document.getElementById('countdownTimer');
  var payBtn = document.getElementById('payReservationBtn');
  var alertBox = document.getElementById('resAlert');

  function updateCountdown() {
    if (!timerEl) return;
    var diff = expiresAtMs - Date.now();
    if (diff <= 0) {
      timerEl.textContent = '00:00:00';
      if (payBtn) payBtn.disabled = true;
      window.Apex.showAlert(alertBox, 'Your hold has expired. Refreshing status...', 'warning');
      setTimeout(function () { window.location.reload(); }, 1500);
      return;
    }
    var hrs = Math.floor(diff / 3600000);
    var mins = Math.floor((diff % 3600000) / 60000);
    var secs = Math.floor((diff % 60000) / 1000);
    timerEl.textContent =
      String(hrs).padStart(2, '0') + ':' +
      String(mins).padStart(2, '0') + ':' +
      String(secs).padStart(2, '0');
  }

  if (status === 'reserved' || status === 'pending_payment') {
    updateCountdown();
    setInterval(updateCountdown, 1000);
  }

  if (payBtn) {
    payBtn.addEventListener('click', async function () {
      window.Apex.hideAlert(alertBox);
      payBtn.disabled = true;
      payBtn.textContent = 'Connecting to Paystack...';
      try {
        var res = await window.Apex.apiFetch('/api/payments/initialize', {
          method: 'POST',
          body: { accessToken: token },
        });
        window.location.href = res.payment.authorizationUrl;
      } catch (err) {
        window.Apex.showAlert(alertBox, err.message, 'danger');
        payBtn.disabled = false;
        payBtn.textContent = 'Pay Now with Paystack (MoMo / Card)';
      }
    });
  }
});
