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

test("the promotional workspace hero appears only inside the calculator page", () => {
  const calculatorStart = appHtml.indexOf('<section class="page active" id="calculator">');
  const heroStart = appHtml.indexOf('<section class="intro">');
  assert.ok(calculatorStart >= 0 && heroStart > calculatorStart);
});

test("calculator is the default application page and company settings remain available", () => {
  assert.ok(appHtml.includes('class="page active" id="calculator"'));
  assert.ok(appHtml.includes("requestedPage==='cabinet'"));
  assert.ok(appHtml.includes("showPage('cabinet')"));
  assert.ok(appHtml.includes("else if(currentRole==='executor')"));
  assert.ok(appHtml.includes("showPage('orders')"));
});


test("failed company pricing load disables the calculator instead of showing local default prices", () => {
  const start = appHtml.indexOf("async function initializeCloudSession()");
  const end = appHtml.indexOf("\nfunction applyRolePermissions()", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("companySettingsLoaded=false;"));
  assert.ok(handler.includes("await loadCloudSettings();"));
  assert.ok(handler.includes("companySettingsLoaded=true;"));
  assert.ok(handler.includes("connectionFailure(true);"));
  assert.ok(handler.includes("lockPrices(true);"));
  assert.ok(appHtml.includes("Не удалось загрузить тарифы компании"));
  assert.ok(handler.includes("if(currentRole!=='executor'&&!companySettingsLoaded)"));
  assert.ok(handler.includes("calculatorTab.style.display='none'"));
  assert.ok(handler.includes("$('save').disabled=true;"));
  assert.ok(handler.includes("showPage('orders')"));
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


test("an expired invitation does not block an existing user from opening their own account", () => {
  const start = authScript.indexOf("async function acceptInvitationIfNeeded()");
  const end = authScript.indexOf("\nfunction escapeHTML", start);
  const handler = authScript.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes('if (error.message === "invitation_invalid_or_expired")'));
  assert.ok(handler.includes("invitationHandled = true;"));
  assert.ok(handler.includes("return false;"));
  assert.ok(handler.includes("Вы можете войти в свой аккаунт"));
  assert.ok(handler.includes("throw error;"), "unexpected API failures must still surface");
  assert.ok(authScript.includes("await acceptInvitationIfNeeded();\n    if (await loadAccount()) location.replace(\"/\");"));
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


test("customer search ignores stale responses that finish after a newer query", () => {
  const start = appHtml.indexOf("let customerSearchRequest=0;");
  const end = appHtml.indexOf("\nfunction renderCustomers()", start);
  const loader = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(loader.includes("const requestId=++customerSearchRequest;"));
  assert.ok(loader.includes("if(requestId!==customerSearchRequest)return;"));
  assert.ok(loader.indexOf("if(requestId!==customerSearchRequest)return;") < loader.indexOf("cloudCustomers=data.customers||[]"));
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
  assert.ok(appHtml.includes("function renderOrders(orders,append=false)"));
  assert.ok(appHtml.includes("createCloudOrder"));
  assert.ok(appHtml.includes("orderStatusLabels"));
  assert.ok(appHtml.includes("currentRole==='executor'"));
  assert.ok(appHtml.includes("assignedTo:select.value||null"));
  assert.ok(appHtml.includes("ordersTab"));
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
  assert.ok(handler.includes("if(historyButton.getAttribute('aria-disabled')==='true')return;"));
  assert.ok(handler.includes("historyButton.setAttribute('aria-disabled','true')"));
  assert.ok(handler.includes('finally{historyButton.disabled=false;historyButton.removeAttribute("aria-disabled");}'));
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
  assert.ok(appHtml.includes("showWeekWorkload([...week.values()],picker,requestId,scope)"));
  assert.ok(appHtml.includes("scheduledFrom="));
  assert.ok(appHtml.includes("scheduledTo="));
  assert.ok(appHtml.includes("Запланированные работы на неделю"));
});


test("finance tab is exposed to authorized cloud roles and hidden from executors", () => {
  assert.ok(appHtml.includes("$('financeTab').style.display=cloudMode&&canCalculate?'':'none'"));
  assert.ok(appHtml.includes("if(!canCalculate && $('finance').classList.contains('active'))showPage('calculator')"));
});


test("finance workspace exposes audited reversals and employee/order reports", () => {
  assert.ok(appHtml.includes('id="employeeFinanceReport"'));
  assert.ok(appHtml.includes('id="orderFinanceReport"'));
  assert.ok(appHtml.includes("Аннулировать"));
  assert.ok(appHtml.includes("/api/payments/reverse"));
  assert.ok(appHtml.includes("История оплат"));
  assert.ok(appHtml.includes("Оплачен полностью"));
});


test("an unauthenticated session is treated as signed out, not as a cloud connection failure", () => {
  assert.ok(appHtml.includes("error.status=response.status"));
  assert.match(appHtml,/if\(error\?\.status===401\)\s*\{\s*\$\('cloudRecovery'\)\.hidden=true;\s*\$\('storageNotice'\)\.textContent=localNotice;\s*return;/);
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


test("payment retries preserve separate pending intents until each is confirmed", () => {
  const start = appHtml.indexOf("async function recordPayment()");
  const end = appHtml.indexOf("\nlet calendarWeekStart", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("pendingPayments[paymentFingerprint]=idempotencyKey"));
  assert.ok(handler.includes("localStorage.setItem(storageKey,JSON.stringify({keys:pendingPayments}))"));
  assert.ok(handler.includes("delete pendingPayments[paymentFingerprint]"));
  assert.ok(handler.includes("if(Object.keys(pendingPayments).length)"));
  assert.ok(handler.includes("typeof pendingPayments[paymentFingerprint]==='string'"));
});

test("executor options ignore stale responses after a newer assignee refresh", () => {
  const start = appHtml.indexOf("let executorLoadRequest=0;");
  const end = appHtml.indexOf("\nlet orderLoadRequest=0,weekRequest=0,ordersCursor=null;", start);
  const loader = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(loader.includes("const requestId=++executorLoadRequest;"));
  assert.ok(loader.includes("if(requestId!==executorLoadRequest)return;"));
  assert.ok(loader.indexOf("if(requestId!==executorLoadRequest)return;") < loader.indexOf("cloudExecutors=data.executors||[];"));
});

test("team roster ignores stale responses after a newer team refresh", () => {
  const start = appHtml.indexOf("let teamLoadRequest=0;");
  const end = appHtml.indexOf("\nasync function initializeCloudSession()", start);
  const loader = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(loader.includes("const requestId=++teamLoadRequest;"));
  assert.ok(loader.includes("if(requestId!==teamLoadRequest)return;"));
  assert.ok(loader.includes("if(requestId===teamLoadRequest){box.innerHTML=''"));
  assert.ok(loader.indexOf("if(requestId!==teamLoadRequest)return;") < loader.indexOf("box.innerHTML=''"));
});

test("order list and calendar ignore stale responses from an earlier refresh", () => {
  const start = appHtml.indexOf("let orderLoadRequest=0,weekRequest=0,ordersCursor=null;");
  const end = appHtml.indexOf("\nlet financeBalances=[];", start);
  const loader = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(loader.includes("const requestId=++orderLoadRequest;"));
  assert.ok(loader.includes("if(requestId!==orderLoadRequest)return;"));
  assert.ok(loader.includes("const requestId=++weekRequest;"));
  assert.ok(loader.includes("if(requestId!==weekRequest)return;"));
  assert.ok(loader.indexOf("if(requestId!==weekRequest)return;") < loader.indexOf("showWeekWorkload([...week.values()],picker,requestId,scope)"));
  assert.ok(loader.indexOf("if(requestId!==orderLoadRequest)return;") < loader.indexOf("renderOrders(records,Boolean(cursor))"));
});

test("finance report ignores stale month responses that finish after a newer request", () => {
  const start = appHtml.indexOf("let financeBalances=[];");
  const end = appHtml.indexOf("\nfunction paymentIdempotencyStorageKey()", start);
  const loader = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(loader.includes("let financeLoadRequest=0;"));
  assert.ok(loader.includes("const requestId=++financeLoadRequest;"));
  assert.ok(loader.includes("if(requestId!==financeLoadRequest)return;"));
  assert.ok(loader.indexOf("if(requestId!==financeLoadRequest)return;") < loader.indexOf("$('financeReceived').textContent=rub(data.summary"));
});

test("payment retry key is reused only for an identical payment intent", () => {
  const start = appHtml.indexOf("async function recordPayment()");
  const end = appHtml.indexOf("\nlet calendarWeekStart", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("const paymentFingerprint=JSON.stringify(intent)"));
  assert.ok(handler.includes("orderId:balance.orderId,amount"));
  assert.ok(handler.includes("paymentMethod:$('paymentMethod').value"));
  assert.ok(handler.includes("note:$('paymentNote').value.trim()"));
  assert.ok(handler.includes("typeof pendingPayments[paymentFingerprint]==='string'"));
  assert.ok(handler.includes("pendingPayments[paymentFingerprint]=idempotencyKey"));
  assert.ok(handler.includes("localStorage.setItem(storageKey,JSON.stringify({keys:pendingPayments}))"));
});

test("payment retries preserve other ambiguous intents and remove only the confirmed intent", () => {
  const start = appHtml.indexOf("async function recordPayment()");
  const end = appHtml.indexOf("\nlet calendarWeekStart", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("const storageKey=paymentIdempotencyStorageKey();"));
  assert.ok(handler.includes("pendingPayments={...stored.keys}"));
  assert.ok(handler.includes("pendingPayments[stored.fingerprint]=stored.idempotencyKey"));
  assert.ok(handler.includes("delete pendingPayments[paymentFingerprint]"));
  assert.ok(handler.includes("if(Object.keys(pendingPayments).length)localStorage.setItem(storageKey,JSON.stringify({keys:pendingPayments}))"));
  assert.ok(!appHtml.includes("let pendingPaymentIdempotencyKey=null"));
});


test("order creation reuses the saved calculation and idempotency key after an ambiguous response", () => {
  const start = appHtml.indexOf("async function createCloudOrder()");
  const end = appHtml.indexOf("\nfunction roleLabel", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("ck_pending_order_"));
  assert.ok(handler.includes("JSON.parse(localStorage.getItem(keyStorage)||'null')"));
  assert.ok(handler.includes("pending.fingerprint!==fingerprint"));
  assert.ok(handler.includes("pending={fingerprint,calculationId,idempotencyKey:crypto.randomUUID()}"));
  assert.ok(handler.includes("localStorage.setItem(keyStorage,JSON.stringify(pending))"));
  assert.ok(handler.includes("calculationId:pending.calculationId"));
  assert.ok(handler.includes("idempotencyKey:pending.idempotencyKey"));
  assert.ok(handler.includes("localStorage.removeItem(keyStorage)"));
  assert.ok(handler.includes("Заказ создан. Не удалось обновить список:"));
});

test("finance and history cards use distinct headings beneath their page titles", () => {
  const financeStart = appHtml.indexOf('<section class="page" id="finance">');
  const historyStart = appHtml.indexOf('<section class="page" id="history">');
  const financeEnd = appHtml.indexOf('</section>', financeStart);
  const historyEnd = appHtml.indexOf('</section>', historyStart);
  assert.ok(appHtml.slice(financeStart, financeEnd).includes('<h2>Сводка за месяц</h2>'));
  assert.ok(appHtml.slice(historyStart, historyEnd).includes('<h2>Сохранённые сметы</h2>'));
});

test("workspace controls expose visible keyboard focus styling", () => {
  assert.ok(appHtml.includes(":where(button,a,input,select,textarea,[tabindex]):focus-visible"));
  assert.ok(appHtml.includes(".field input:focus-visible,.field select:focus-visible,.field textarea:focus-visible"));
});

test("active workspace navigation item exposes aria-current page state", () => {
  assert.ok(appHtml.includes("if(active)t.setAttribute('aria-current','page')"));
  assert.ok(appHtml.includes("else t.removeAttribute('aria-current')"));
});

test("mobile navigation moves keyboard focus into and back out of the drawer", () => {
  assert.ok(appHtml.includes("if(visible&&!wasOpen)$('menuClose')?.focus()"));
  assert.ok(appHtml.includes("if(isMobile)menuToggle.focus()"));
  assert.ok(appHtml.includes("mainNav.querySelector('button.tab.active')?.focus()"));
});

test("open mobile navigation keeps Tab focus inside the drawer", () => {
  assert.ok(appHtml.includes("event.key!=='Tab'||!mainNav?.classList.contains('open')"));
  assert.ok(appHtml.includes("event.shiftKey&&document.activeElement===first"));
  assert.ok(appHtml.includes("!event.shiftKey&&document.activeElement===last"));
  assert.ok(appHtml.includes("event.preventDefault();last.focus()"));
  assert.ok(appHtml.includes("event.preventDefault();first.focus()"));
});

test("mobile navigation makes background workspace inert while drawer is open", () => {
  assert.ok(appHtml.includes("workspaceMain=document.querySelector('main')"));
  assert.ok(appHtml.includes("if(workspaceMain)workspaceMain.inert=visible"));
});

test("cleaning type selector exposes its selected state accessibly", () => {
  assert.ok(appHtml.includes('data-type="regular" aria-pressed="true"'));
  assert.ok(appHtml.includes('data-type="general" aria-pressed="false"'));
  assert.ok(appHtml.includes("x.setAttribute('aria-pressed',String(x.dataset.type===type))"));
  assert.ok(appHtml.includes("x.setAttribute('aria-pressed',String(x.dataset.type==='regular'))"));
});


test("order retry fingerprint changes when the selected customer changes", () => {
  const start = appHtml.indexOf("async function createCloudOrder()");
  const end = appHtml.indexOf("\nfunction roleLabel", start);
  const handler = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(handler.includes("customerId:selectedCustomerId||null"));
  assert.ok(handler.indexOf("customerId:selectedCustomerId||null") < handler.indexOf("let pending=null"));
  assert.ok(handler.includes("pending.fingerprint!==fingerprint"));
});

test("sign-in and account dashboard share the polished responsive workspace design", () => {
  const authCss = authHtml.slice(authHtml.indexOf("<style>"), authHtml.indexOf("</style>"));
  assert.ok(authCss.includes("radial-gradient(ellipse at 12% 8%"));
  assert.ok(authCss.includes(".card{padding:30px"));
  assert.ok(authCss.includes("input:focus-visible"));
  assert.ok(authCss.includes(".company-item:hover"));
  assert.ok(authCss.includes("@media(max-width:520px)"));
  assert.ok(authCss.includes("prefers-reduced-motion:reduce"));
});

test("company workspace sections use structured desktop grids and mobile stacking", () => {
  const workspaceCss = appHtml.slice(appHtml.lastIndexOf("/* KLININGKALK — unified responsive company workspace layouts */"));
  assert.ok(workspaceCss.includes("#customers.page.active"));
  assert.ok(workspaceCss.includes("#orders>.card:nth-of-type(3){grid-column:span 6}"));
  assert.ok(workspaceCss.includes("#finance>.card:nth-of-type(4),#finance>.card:nth-of-type(5),#finance>.card:nth-of-type(6){grid-column:span 4}"));
  assert.ok(workspaceCss.includes("@media(max-width:999px)"));
  assert.ok(workspaceCss.includes("flex-direction:column"));
  assert.ok(workspaceCss.includes("@media(max-width:600px)"));
});

test("customer, order, finance and history records have consistent interactive card states", () => {
  const interactionCss = appHtml.slice(appHtml.lastIndexOf("/* Refined interaction states for customer, order, finance and history records */"));
  assert.ok(interactionCss.includes("#customers .record:hover"));
  assert.ok(interactionCss.includes("#orders .record:hover"));
  assert.ok(interactionCss.includes("#finance .list .record:hover"));
  assert.ok(interactionCss.includes("#history .record:hover"));
  assert.ok(interactionCss.includes("#ordersCalendar>div"));
  assert.ok(interactionCss.includes("prefers-reduced-motion:reduce"));
  assert.ok(interactionCss.includes("@media(max-width:600px)"));
});

test("customer editing uses an inline mobile-friendly form instead of browser prompts", () => {
  const start = appHtml.indexOf("function renderCustomers()");
  const end = appHtml.indexOf("const orderStatusLabels", start);
  const renderer = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(renderer.includes("customer-edit-form"));
  assert.ok(renderer.includes("customer-edit-actions"));
  assert.ok(renderer.includes("await apiRequest('/api/customers',{method:'PUT'"));
  assert.ok(/cancel\.addEventListener\('click',\(\)=>\{\s*customerDrafts\.delete\(row\);\s*renderCustomers\(\);/.test(renderer));
  assert.ok(!renderer.includes("prompt("));
  assert.ok(appHtml.includes("#customers .customer-edit-form{display:grid"));
  assert.ok(appHtml.includes("@media(max-width:600px){#customers .customer-edit-form{grid-template-columns:1fr}"));
});

test("team management controls are shown only to roles authorized by the API", () => {
  const start = appHtml.indexOf("async function loadCloudTeam()");
  const end = appHtml.indexOf("async function initializeCloudSession()", start);
  const loader = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(loader.includes("['owner','administrator'].includes(currentRole)"));
  assert.ok(loader.includes("currentRole==='owner' || (currentRole==='administrator' && invite.role!=='administrator')"));
});

test("order creation form is hidden from executors while their order workspace remains available", () => {
  assert.ok(appHtml.includes('<div class="card" id="orderCreateCard">'));
  const start = appHtml.indexOf("function applyRolePermissions()");
  const end = appHtml.indexOf("\nfunction toast(", start);
  const permissions = appHtml.slice(start, end);
  assert.ok(start >= 0 && end > start);
  assert.ok(permissions.includes("$('orderCreateCard').style.display=canCalculate?'':'none'"));
  assert.ok(permissions.includes("$('ordersTab').style.display=cloudMode?'':'none'"));
  assert.ok(permissions.includes("const canCalculate=['owner','administrator','manager'].includes(currentRole)"));
});

test("only a matching receipt clears the pending payment or reversal", async () => {
  const { runInNewContext } = await import("node:vm");
  const storage = new Map(), sent = [];
  const fields = { paymentOrder: { value: "ord" }, paymentAmount: { value: "50" },
    paymentNote: { value: "" }, paymentMethod: { value: "cash" }, recordPayment: {}, paymentStatus: {}, paymentBack: {} };
  let reply;
  const context = {
    currentCompanyId: "company", paymentReturn: {}, financeBalances: [{ orderId: "ord", balanceAmount: 100 }],
    $: key => fields[key], crypto, toast() {}, loadFinance() {},
    localStorage: { getItem: k => storage.get(k), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
    apiRequest: async (_, options) => {
      sent.push(JSON.parse(options.body).idempotencyKey);
      if (reply instanceof Error) throw reply;
      return reply;
    }
  };
  const start = appHtml.indexOf("function reversalIdempotencyStorageKey");
  const end = appHtml.indexOf("\nlet calendarWeekStart", start);
  assert.ok(start >= 0 && end > start);
  runInNewContext(appHtml.slice(start, end), context);
  for (const reverse of [false, true]) {
    sent.length = 0;
    const run = () => reverse ? context.reversePayment({ id: "p" }, "duplicate") : context.recordPayment();
    for (reply of [{}, { ok: true, payment: { id: "p", orderId: "wrong", amount: 50, paymentMethod: "cash" },
      reversal: { id: "r", paymentId: "wrong" } }, Object.assign(new Error("unconfirmed"), { status: 409 })]) {
      if (reverse) await assert.rejects(run);
      else await run();
      assert.equal(storage.size, 1);
      if (!reverse) assert.equal(context.paymentReturn.saved, undefined);
      assert.equal(fields.paymentAmount.value, reverse ? "" : "50");
    }
    reply = { ok: true, payment: { id: "p", orderId: "ord", amount: 50, paymentMethod: "cash" },
      reversal: { id: "r", paymentId: "p" } };
    await run();
    assert.equal(storage.size, 0);
    if (!reverse) {
      assert.equal(context.paymentReturn.saved.orderId, "ord");
      assert.equal(context.paymentReturn.saved.amount, 50);
      assert.equal(fields.paymentBack.disabled, false);
    }
    assert.equal(sent.length, 4);
    assert.equal(new Set(sent).size, 1);
  }
});
