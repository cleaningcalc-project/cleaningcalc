import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const authHtml = readFileSync(new URL("../auth.html", import.meta.url), "utf8");
const appHtml = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const scriptStart = authHtml.lastIndexOf("<script>");
const scriptEnd = authHtml.lastIndexOf("</script>");
const authScript = authHtml.slice(scriptStart + "<script>".length, scriptEnd);

test("authenticated users see their account dashboard instead of the login form", () => {
  assert.ok(authScript.includes("function renderAccount(data)"));
  assert.ok(authScript.includes("account.classList.remove(\"hidden\")"));
  assert.ok(authScript.includes("user.fullName"));
  assert.ok(authScript.includes("user.email"));
  assert.ok(authScript.includes("company.companyName"));
  assert.ok(authScript.includes("logoutButton"));
  assert.ok(authScript.includes('fetch("/api/auth/me"'));
  assert.ok(authScript.includes('if (response.status === 401)'));
});

test("successful login and email verification open the app after loading the account", () => {
  assert.ok(authScript.includes("renderAccount(data)"));
  const loginStart = authScript.indexOf('loginForm.addEventListener("submit"');
  const loginEnd = authScript.indexOf('registerForm.addEventListener("submit"');
  const loginHandler = authScript.slice(loginStart, loginEnd);
  assert.ok(loginHandler.includes('if (await loadAccount()) location.replace("/");'));
  assert.ok(authScript.includes('await api("/api/auth/verify", { token });\n    if (await loadAccount()) location.replace("/");'));
});

test("calculator is the default application page and company settings remain available", () => {
  assert.ok(appHtml.includes('class="page active" id="calculator"'));
  assert.ok(appHtml.includes("requestedPage==='cabinet'"));
  assert.ok(appHtml.includes("showPage('cabinet')"));
  assert.ok(appHtml.includes("else if(currentRole==='executor')"));
  assert.ok(appHtml.includes("showPage('orders')"));
});


test("company switching reloads a clean tenant context and validates the selected membership", () => {
  const selectorStart = appHtml.indexOf("$('companySelector').addEventListener('change'");
  const selectorHandler = appHtml.slice(selectorStart, appHtml.indexOf("\n});", selectorStart) + 4);
  assert.ok(selectorStart >= 0);
  assert.ok(selectorHandler.includes("cloudCompanies.find(x=>x.companyId===$('companySelector').value)"));
  assert.ok(selectorHandler.includes("if(!selected||selected.companyId===currentCompanyId)return;"));
  assert.ok(selectorHandler.includes("window.location.assign('/?companyId='+encodeURIComponent(selected.companyId))"));
  assert.ok(selectorHandler.includes("clean page context"));
  assert.ok(!selectorHandler.includes("history=[];"));
  assert.ok(!selectorHandler.includes("const previous="));
});


test("invited users cannot replace the invitation company and must match the invited email", () => {
  assert.ok(authScript.includes('if (invitationToken) delete values.companyName;'));
  assert.ok(authScript.includes('if (invitationToken) values.invitationToken = invitationToken;'));
  assert.ok(authScript.includes('registerForm.elements.companyName.disabled = true;'));
  assert.ok(authScript.includes('registerForm.elements.companyName.required = false;'));
  assert.ok(authScript.includes('await acceptInvitationIfNeeded();\n    if (await loadAccount()) location.replace("/");'));
  assert.ok(authScript.includes('await api("/api/team/accept", { token: invitationToken });'));
});

test("account dashboard escapes user and company-provided text before rendering HTML", () => {
  assert.ok(authScript.includes("function escapeHTML(value)"));
  assert.ok(authScript.includes('escapeHTML(user.fullName || "Пользователь")'));
  assert.ok(authScript.includes('escapeHTML(user.email || "")'));
  assert.ok(authScript.includes("escapeHTML(company.companyName)"));
  assert.ok(authScript.includes("encodeURIComponent(company.companyId)"));
});


test("customer directory is role-gated and connected to the calculator and cloud API", () => {
  assert.ok(appHtml.includes('id="customersTab"'));
  assert.ok(appHtml.includes('id="customers"'));
  assert.ok(appHtml.includes('id="customerSearch"'));
  assert.ok(appHtml.includes('id="createCustomer"'));
  assert.ok(appHtml.includes("function loadCloudCustomers(query='')"));
  assert.ok(appHtml.includes("function renderCustomers()"));
  assert.ok(appHtml.includes("customerId:selectedCustomerId||undefined"));
  assert.ok(appHtml.includes("await loadCloudCustomers($('customerSearch').value)"));
  assert.ok(appHtml.includes("selectedCustomerId=r.customerId||null"));
  assert.ok(appHtml.includes("cloudMode&&canCalculate"));
});

test("orders workspace is connected to the cloud dashboard and role-specific actions", () => {
  assert.ok(appHtml.includes('data-page="orders"'));
  assert.ok(appHtml.includes('id="orders"'));
  assert.ok(appHtml.includes('id="createOrder"'));
  assert.ok(appHtml.includes("function loadCloudOrders()"));
  assert.ok(appHtml.includes("function loadCloudExecutors()"));
  assert.ok(appHtml.includes("function renderOrders(orders)"));
  assert.ok(appHtml.includes("createCloudOrder"));
  assert.ok(appHtml.includes("orderStatusLabels"));
  assert.ok(appHtml.includes("currentRole==='executor'"));
  assert.ok(appHtml.includes("assignedTo:select.value||null"));
  assert.ok(appHtml.includes("ordersTab"));
  assert.ok(appHtml.includes('id="orderCreateCard"'));
  assert.ok(appHtml.includes("$('orderCreateCard').style.display=canCalculate?'':'none';"));
  assert.ok(appHtml.includes("assigned:['new','in_progress','cancelled']"));
  assert.ok(appHtml.includes("in_progress:['assigned','completed','cancelled']"));
  assert.ok(appHtml.includes("cancelled:['new']"));
});

test("order cards provide a safe map route link when an address is available", () => {
  const start = appHtml.indexOf("function renderOrders(orders)");
  const end = appHtml.indexOf("async function createCloudOrder()", start);
  const renderer = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(renderer.includes("https://yandex.ru/maps/?text='+encodeURIComponent(order.address)"));
  assert.ok(renderer.includes("route.target='_blank'"));
  assert.ok(renderer.includes("route.rel='noopener noreferrer'"));
  assert.ok(renderer.includes("if(order.address)"));
  assert.ok(renderer.includes("route.textContent='Маршрут'"));
});

test("order history button shows loading and a visible result or error", () => {
  const start = appHtml.indexOf("historyButton.addEventListener('click'");
  const end = appHtml.indexOf("controls.append(historyButton)", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0);
  assert.ok(handler.includes("Загружаем историю заказа..."));
  assert.ok(handler.includes("История изменений пока пуста."));
  assert.ok(handler.includes("Не удалось загрузить историю: "));
  assert.ok(handler.includes("aria-live"));
  assert.ok(handler.includes("finally{historyButton.disabled=false;}"));
});


test("order workspace exposes scheduling fields and manager rescheduling controls", () => {
  assert.ok(appHtml.includes('id="orderScheduledAt" type="datetime-local"'));
  assert.ok(appHtml.includes("Запланировано:"));
  assert.ok(appHtml.includes("Сохранить время"));
  assert.ok(appHtml.includes("scheduledAt:"));
});


test("orders workspace includes a weekly calendar and navigation controls", () => {
  assert.ok(appHtml.includes('id="ordersCalendar"'));
  assert.ok(appHtml.includes('id="calendarPrev"'));
  assert.ok(appHtml.includes('id="calendarNext"'));
  assert.ok(appHtml.includes('id="calendarToday"'));
  assert.ok(appHtml.includes("renderOrderCalendar(data.orders||[])"));
  assert.ok(appHtml.includes("Запланированные работы на неделю"));
  assert.ok(appHtml.includes("open.textContent='К заказу'"));
  assert.ok(appHtml.includes("node.dataset.orderId===o.id"));
  assert.ok(appHtml.includes("card.dataset.orderId=order.id"));
});


test("finance month defaults use the browser's local calendar month, not UTC", () => {
  assert.ok(appHtml.includes("function localMonthKey(date)"));
  assert.ok(appHtml.includes("$('financeMonth').value=localMonthKey(new Date());"));
  assert.ok(!appHtml.includes("$('financeMonth').value=new Date().toISOString().slice(0,7);"));
});

test("finance tab is exposed to authorized cloud roles and hidden from executors", () => {
  assert.ok(appHtml.includes("$('financeTab').style.display=cloudMode&&canCalculate?'':'none'"));
  assert.ok(appHtml.includes("if(!canCalculate && $('finance').classList.contains('active'))showPage('calculator')"));
});


test("finance workspace exports a complete spreadsheet-friendly CSV report safely", () => {
  assert.ok(appHtml.includes('id="exportFinanceCsv"'));
  assert.ok(appHtml.includes("function exportFinanceCsv()"));
  assert.ok(appHtml.includes("function csvCell(value)"));
  assert.ok(appHtml.includes("text.replace("));
  assert.ok(appHtml.includes("typeof value==='string'"));
  assert.ok(appHtml.includes("[=+@-]"));
  assert.ok(appHtml.includes("const csv='\\uFEFF'+rows.map(row=>row.map(csvCell).join(';')).join('\\r\\n')"));
  assert.ok(appHtml.includes("financeReportData.employeeReport"));
  assert.ok(appHtml.includes("financeReportData.orderReport"));
  assert.ok(appHtml.includes("financeReportData.payments"));
  assert.ok(appHtml.includes("exportFinanceCsv').addEventListener('click',exportFinanceCsv)"));
});

test("finance workspace exposes audited reversals and employee/order reports", () => {
  assert.ok(appHtml.includes('id="employeeFinanceReport"'));
  assert.ok(appHtml.includes('id="orderFinanceReport"'));
  assert.ok(appHtml.includes("Аннулировать"));
  assert.ok(appHtml.includes("/api/payments/reverse"));
  assert.ok(appHtml.includes("История оплат"));
  assert.ok(appHtml.includes("Оплачен полностью"));
});


test("finance payment form previews the selected balance and can fill the full remainder", () => {
  assert.ok(appHtml.includes('id="paymentBalanceTitle"'));
  assert.ok(appHtml.includes('id="paymentBalanceMeta" aria-live="polite"'));
  assert.ok(appHtml.includes('id="fillPaymentBalance" disabled'));
  assert.ok(appHtml.includes("function updatePaymentBalancePreview()"));
  assert.ok(appHtml.includes("$('paymentAmount').value=String(balance.balanceAmount)"));
  assert.ok(appHtml.includes("$('paymentOrder').addEventListener('change',updatePaymentBalancePreview)"));
  assert.ok(appHtml.includes("'Уже получено: '+rub(balance.paidAmount||0)+' · Остаток: '+rub(balance.balanceAmount||0)"));
});

test("payment reversal uses an accessible dialog instead of a browser prompt", () => {
  assert.ok(appHtml.includes('id="paymentReverseDialog"'));
  assert.ok(appHtml.includes('id="paymentReverseReason" maxlength="500" minlength="3" required'));
  assert.ok(appHtml.includes('id="paymentReverseStatus" aria-live="polite"'));
  assert.ok(appHtml.includes("openPaymentReverseDialog(payment,reverse)"));
  assert.ok(appHtml.includes("await apiRequest('/api/payments/reverse'"));
  assert.ok(!appHtml.includes("prompt('Причина аннулирования платежа"));
});

test("an unauthenticated session is treated as signed out, not as a cloud connection failure", () => {
  assert.ok(appHtml.includes("error.status=response.status"));
  assert.ok(appHtml.includes("if(error?.status===401||error?.message==='unauthorized')return;"));
});


test("cloud company settings are committed to the UI only after the API save succeeds", () => {
  const start = appHtml.indexOf("$('saveSettings').addEventListener('click',async()=>{");
  const end = appHtml.indexOf("$('clearHistory').addEventListener('click'", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("const nextSettings={"));
  assert.ok(handler.includes("await apiRequest('/api/settings'"));
  assert.ok(handler.includes("settings=nextSettings;"));
  assert.ok(handler.indexOf("await apiRequest('/api/settings'") < handler.indexOf("settings=nextSettings;"));
  assert.ok(handler.includes("saveButton.disabled=true;"));
  assert.ok(handler.includes("finally{"));
  assert.ok(handler.includes("saveButton.disabled=false;"));
  assert.ok(handler.includes("catch(error){"));
});
