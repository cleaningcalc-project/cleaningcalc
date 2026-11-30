export function escapeHtml(value) {
  return String(value || "").replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[char]);
}

export async function sendEmail(env, { to, subject, html, text }) {
  const apiKey = env.RESEND_API_KEY;
  const from = env.RESEND_FROM_EMAIL;
  if (!apiKey || !from) return { sent: false, configured: false };
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ from, to: [to], subject, html, text })
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error("Email provider rejected the message: " + response.status + " " + detail.slice(0, 300));
  }
  return { sent: true, configured: true };
}

export function appBaseUrl(request, env) {
  const configured = String(env.APP_BASE_URL || new URL(request.url).origin).replace(/\/+$/, "");
  const url = new URL(configured);
  if (url.protocol !== "https:" && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
    throw new Error("APP_BASE_URL must use HTTPS");
  }
  return url.origin;
}

export function emailShell(title, body) {
  return '<div style="font-family:Arial,sans-serif;max-width:560px;margin:32px auto;padding:24px;color:#172033">' +
    '<h1 style="font-size:22px">' + escapeHtml(title) + '</h1>' +
    '<div style="font-size:15px;line-height:1.6">' + body + '</div>' +
    '<p style="margin-top:28px;color:#667085;font-size:12px">КлинингКальк — рабочее пространство клининговой компании</p></div>';
}
