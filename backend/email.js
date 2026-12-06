// Sending email through any provider with a Resend-compatible HTTP API (Resend, and several others).
// Nothing is sent, and nothing breaks, until EMAIL_API_KEY and EMAIL_FROM are set. See the README.

export const emailConfigured = (env) => !!(env.EMAIL_API_KEY && env.EMAIL_FROM);

export async function sendEmail(env, { to, subject, text, html }) {
  if (!emailConfigured(env)) return { sent: false, reason: 'not_configured' };
  try {
    const res = await fetch(env.EMAIL_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${env.EMAIL_API_KEY}` },
      body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text, html }),
    });
    if (!res.ok) console.error('Email provider refused the message:', res.status);
    return { sent: res.ok, status: res.status };
  } catch (err) {
    console.error('Email could not be sent:', err && err.message);
    return { sent: false, reason: 'network' };
  }
}

/** The address links in emails point at. Set SITE_URL so links can never be built from a spoofed Host header. */
export const siteUrl = (env, url) => String(env.SITE_URL || url.origin).replace(/\/+$/, '');

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function wrap(name, intro, link, button, outro) {
  return {
    text: `Hi ${name},\n\n${intro}\n\n${link}\n\n${outro}\n\nFarmLink`,
    html: `<p>Hi ${esc(name)},</p><p>${esc(intro)}</p><p><a href="${esc(link)}" style="background:#b5562a;color:#fff;padding:12px 20px;text-decoration:none;border-radius:4px;display:inline-block">${esc(button)}</a></p><p>Or paste this into your browser:<br>${esc(link)}</p><p>${esc(outro)}</p><p>FarmLink</p>`,
  };
}
export const verifyMessage = (name, link) => ({
  subject: 'Confirm your email for FarmLink',
  ...wrap(name, 'Please confirm your email address so your farm shop can appear on FarmLink.', link, 'Confirm my email',
    'This link works once and expires in 24 hours. If you did not sign up, you can ignore this email.'),
});
export const resetMessage = (name, link) => ({
  subject: 'Reset your FarmLink password',
  ...wrap(name, 'Someone asked to reset the password for your FarmLink account. Use the button below to choose a new one.', link, 'Choose a new password',
    'This link works once and expires in 1 hour. If you did not ask for this, ignore this email: your password has not changed.'),
});

// ---------- order emails ----------
const plain = (name, lines, subject) => ({
  subject,
  text: `Hi ${name},\n\n${lines.join('\n')}\n\nFarmLink`,
  html: `<p>Hi ${esc(name)},</p>${lines.map((l) => `<p>${esc(l)}</p>`).join('')}<p>FarmLink</p>`,
});
const money = (n) => `$${Number(n).toFixed(2)}`;
export const orderMessages = {
  /** To the farmer: someone ordered from your shop. */
  newForFarmer: (farmerName, order, part, items) => plain(farmerName, [
    `You have a new order (${order.code}) from ${order.buyer_name}.`,
    ...items.map((i) => `${i.quantity} x ${i.name} (${i.unit}) at ${money(i.price)} = ${money(i.line_total)}`),
    `Products: ${money(part.subtotal)}${part.delivery_fee ? ` + delivery ${money(part.delivery_fee)}` : ''}. ${order.delivery_method === 'delivery' ? 'Delivery to: ' + order.delivery_address : 'The buyer will collect.'}`,
    `Payment: ${order.payment_method === 'ecocash' ? 'EcoCash, paid directly to you' : 'cash'}. Buyer phone: ${order.buyer_phone}.`,
    'Log in to your FarmLink dashboard to confirm the order.',
  ], `New FarmLink order ${order.code}`),
  /** To the buyer: we got your order. */
  confirmationForBuyer: (order, parts) => plain(order.buyer_name, [
    `Thank you. Your order ${order.code} has been sent to ${parts.map((p) => p.shop_name).join(' and ')}.`,
    `Total: ${money(order.total)}. Keep this code and your phone number: you can check the progress of your order on FarmLink with them.`,
    order.payment_method === 'ecocash' ? 'You chose to pay by EcoCash: the farm will tell you where to send it.' : 'You chose to pay in cash.',
  ], `Your FarmLink order ${order.code}`),
  /** To the buyer: the farm changed the status. */
  statusForBuyer: (order, part, status) => plain(order.buyer_name, [
    status === 'confirmed' ? `${part.shop_name} has confirmed your order ${order.code}.`
      : status === 'ready' ? `Your order ${order.code} from ${part.shop_name} is ready${order.delivery_method === 'delivery' ? ' and will be delivered' : ' to collect'}.`
      : status === 'completed' ? `Your order ${order.code} from ${part.shop_name} is complete. We would love to hear how it went: you can leave a review on FarmLink with your order code and phone number.`
      : `${part.shop_name} could not fulfil your order ${order.code} and has cancelled it. You have not been charged by FarmLink.`,
  ], `Update on your FarmLink order ${order.code}`),
};
