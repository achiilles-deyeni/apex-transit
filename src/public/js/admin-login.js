document.addEventListener('DOMContentLoaded', function () {
  var form = document.getElementById('adminLoginForm');
  var email = document.getElementById('loginEmail');
  var password = document.getElementById('loginPassword');
  var btn = document.getElementById('loginBtn');
  var alertBox = document.getElementById('loginAlert');

  form.addEventListener('submit', async function (e) {
    e.preventDefault();
    window.Apex.hideAlert(alertBox);
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    try {
      await window.Apex.apiFetch('/api/admin/auth/login', {
        method: 'POST',
        body: { email: email.value.trim(), password: password.value },
      });
      window.location.href = '/admin';
    } catch (err) {
      window.Apex.showAlert(alertBox, err.message, 'danger');
      btn.disabled = false;
      btn.textContent = 'Sign In';
    }
  });
});
