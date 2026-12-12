// Pay link page: opens Razorpay Checkout and confirms the payment with the server.
(function () {
  var el = document.getElementById('pay');
  var btn = document.getElementById('pay-btn');
  var msg = document.getElementById('pay-msg');
  if (!el || !btn || typeof window.Razorpay !== 'function') return;
  var d = el.dataset;
  btn.addEventListener('click', function () {
    var rzp = new window.Razorpay({
      key: d.key, order_id: d.order, amount: Number(d.amount), currency: 'INR', name: 'Resumix', description: 'Credits for ' + d.name,
      handler: function (res) {
        msg.textContent = 'Confirming your payment...';
        fetch('/api/pay/' + encodeURIComponent(d.payment) + '/verify', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-resumix': '1' },
          body: JSON.stringify({ payment_id: res.razorpay_payment_id, signature: res.razorpay_signature }),
        }).then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); }).then(function (x) {
          msg.textContent = x.ok ? 'Paid. ' + x.j.credits + ' credits added. You will get a receipt on WhatsApp.' : (x.j.message || 'We could not confirm the payment.');
          if (x.ok) btn.remove();
        }).catch(function () { msg.textContent = 'We could not confirm the payment. If money left your account, write to support.'; });
      },
    });
    rzp.open();
  });
})();
