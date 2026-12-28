document.addEventListener('DOMContentLoaded', async function () {
  var root = document.getElementById('callbackApp');
  if (!root) return;

  var reference = root.dataset.reference;
  var bookingToken = root.dataset.bookingToken;
  var spinner = document.getElementById('cbSpinner');
  var title = document.getElementById('cbTitle');
  var msg = document.getElementById('cbMessage');
  var actions = document.getElementById('cbActions');
  var el = window.Apex.el;

  if (!reference) {
    spinner.classList.add('d-none');
    title.textContent = 'Missing Payment Reference';
    msg.textContent = 'We could not find a payment reference in this link.';
    actions.classList.remove('d-none');
    actions.appendChild(el('a', { href: '/bookings/lookup', className: 'btn btn-apx-navy' }, 'Retrieve Booking'));
    return;
  }

  try {
    var data = await window.Apex.apiFetch('/api/payments/verify/' + encodeURIComponent(reference));
    spinner.classList.add('d-none');

    if (data.bookingStatus === 'paid') {
      title.textContent = 'Payment Confirmed!';
      msg.textContent = 'Opening your seat map now...';
      var targetToken = data.seatSelectToken || bookingToken;
      if (targetToken) {
        window.location.replace('/seats/' + encodeURIComponent(targetToken));
        return;
      }
      actions.classList.remove('d-none');
      actions.appendChild(el('a', { href: '/bookings/lookup', className: 'btn btn-apx-yellow' }, 'View My Bookings'));
      return;
    }

    if (data.outcome === 'late_overbooked_refund_needed' || data.bookingStatus === 'refund_pending') {
      title.textContent = 'Refund Initiated';
      msg.textContent = 'Your payment arrived after your hold expired and the bus was already full. Our team has been alerted and will contact you to process your refund.';
    } else if (data.outcome === 'amount_mismatch') {
      title.textContent = 'Payment Needs Review';
      msg.textContent = 'The amount received did not match the booking fare. Our support team has been alerted to review this transaction.';
    } else {
      title.textContent = 'Payment Not Completed';
      msg.textContent = 'We could not confirm a successful payment for reference ' + reference + '.';
    }

    actions.classList.remove('d-none');
    actions.appendChild(el('a', { href: '/', className: 'btn btn-apx-navy' }, 'Back to Home'));
  } catch (err) {
    spinner.classList.add('d-none');
    title.textContent = 'Verification Delayed';
    msg.textContent = err.message + ' If you were debited, check your SMS for your confirmation link or contact support.';
    actions.classList.remove('d-none');
    actions.appendChild(el('button', { type: 'button', className: 'btn btn-apx-yellow me-2' }, 'Retry'));
    actions.lastChild.addEventListener('click', function () { window.location.reload(); });
    actions.appendChild(el('a', { href: '/bookings/lookup', className: 'btn btn-outline-secondary' }, 'My Bookings'));
  }
});
