import assert from "node:assert/strict";

const base = process.env.BASE_URL || "http://127.0.0.1:8788";
const origin = base;
const password = "Test-password-2026!";

async function request(path, { method = "GET", body, cookie, ip } = {}) {
  const headers = { origin };
  if (ip) headers["CF-Connecting-IP"] = ip;
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const response = await fetch(base + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual"
  });
  const text = await response.text();
  let data = {};
  try { data = text ? JSON.parse(text) : {}; } catch {}
  const setCookie = response.headers.get("set-cookie") || "";
  return { status: response.status, data, setCookie, response };
}
function cookieFrom(result) {
  const match = result.setCookie.match(/(?:^|,\s*)(ck_session=[^;]+)/);
  assert.ok(match, "Expected a session cookie");
  return match[1];
}
async function expectStatus(result, expected, label) {
  assert.equal(result.status, expected, label + ": " + JSON.stringify(result.data));
}

const suffix = crypto.randomUUID().slice(0, 8);
const owner = await request("/api/auth/register", {
  method: "POST",
  body: { email: `owner-${suffix}@example.test`, password, fullName: "Owner Test", companyName: "Cleaning Test " + suffix }
});
await expectStatus(owner, 201, "owner registration");
const ownerCookie = cookieFrom(owner);

const login = await request("/api/auth/login", {
  method: "POST",
  body: { email: `owner-${suffix}@example.test`, password }
});
await expectStatus(login, 200, "owner login verifies newly registered password");
cookieFrom(login);

const me = await request("/api/auth/me", { cookie: ownerCookie });
await expectStatus(me, 200, "owner session");
assert.equal(me.data.role, "owner");

const customer = await request("/api/customers", {
  method: "POST", cookie: ownerCookie,
  body: { name: "Integration Customer", phone: "+79990000000" }
});
await expectStatus(customer, 201, "create customer");

const invite = await request("/api/invitations", {
  method: "POST", cookie: ownerCookie,
  body: { email: `cleaner-${suffix}@example.test`, role: "cleaner" }
});
await expectStatus(invite, 201, "create cleaner invitation");
assert.ok(invite.data.invitation?.token, "Invitation token must be returned once");
const invitationList = await request("/api/invitations/list", { cookie: ownerCookie });
await expectStatus(invitationList, 200, "owner can list company invitations");
const listedInvite = invitationList.data.invitations.find(item => item.id === invite.data.invitation.id);
assert.ok(listedInvite, "New invitation must appear in company invitation list");
assert.equal(listedInvite.status, "pending", "New invitation status must be pending");
assert.equal(listedInvite.email, `cleaner-${suffix}@example.test`);
assert.equal("token" in listedInvite, false, "Invitation list must not expose raw tokens");
assert.equal("token_hash" in listedInvite, false, "Invitation list must not expose token hashes");

const accepted = await request("/api/invitations/accept", {
  method: "POST",
  body: { token: invite.data.invitation.token, fullName: "Cleaner Test", password }
});
await expectStatus(accepted, 200, "accept cleaner invitation");
const cleanerCookie = cookieFrom(accepted);
const acceptedInvitationList = await request("/api/invitations/list", { cookie: ownerCookie });
await expectStatus(acceptedInvitationList, 200, "owner can inspect accepted invitation status");
assert.equal(acceptedInvitationList.data.invitations.find(item => item.id === invite.data.invitation.id)?.status, "accepted", "Accepted invitation status must update");
const reusedInvitation = await request("/api/invitations/accept", {
  method: "POST",
  body: { token: invite.data.invitation.token, fullName: "Second Cleaner", password }
});
await expectStatus(reusedInvitation, 410, "invitation token cannot be reused");

const concurrentInvite = await request("/api/invitations", {
  method: "POST", cookie: ownerCookie,
  body: { email: `concurrent-cleaner-${suffix}@example.test`, role: "cleaner" }
});
await expectStatus(concurrentInvite, 201, "create invitation for concurrent acceptance test");
const concurrentAccepts = await Promise.all([
  request("/api/invitations/accept", {
    method: "POST",
    body: { token: concurrentInvite.data.invitation.token, fullName: "Concurrent Cleaner A", password }
  }),
  request("/api/invitations/accept", {
    method: "POST",
    body: { token: concurrentInvite.data.invitation.token, fullName: "Concurrent Cleaner B", password }
  })
]);
assert.equal(concurrentAccepts.filter(result => result.status === 200).length, 1, "exactly one concurrent invitation acceptance must succeed");
assert.equal(concurrentAccepts.filter(result => result.status === 410).length, 1, "the losing concurrent invitation acceptance must be rejected");
const concurrentTeam = await request("/api/team", { cookie: ownerCookie });
await expectStatus(concurrentTeam, 200, "inspect team after concurrent invitation acceptance");
assert.equal(concurrentTeam.data.members.filter(member => member.email === `concurrent-cleaner-${suffix}@example.test`).length, 1, "concurrent invitation acceptance must create exactly one company member");
const duplicateCleanerInvite = await request("/api/invitations", {
  method: "POST", cookie: ownerCookie,
  body: { email: `cleaner-${suffix}@example.test`, role: "cleaner" }
});
await expectStatus(duplicateCleanerInvite, 409, "cannot invite an active member again");

const managerInvite = await request("/api/invitations", {
  method: "POST", cookie: ownerCookie,
  body: { email: `manager-${suffix}@example.test`, role: "manager" }
});
await expectStatus(managerInvite, 201, "create manager invitation");
const managerAccepted = await request("/api/invitations/accept", {
  method: "POST",
  body: { token: managerInvite.data.invitation.token, fullName: "Manager Test", password }
});
await expectStatus(managerAccepted, 200, "accept manager invitation");
const managerCookie = cookieFrom(managerAccepted);

const adminInvite = await request("/api/invitations", {
  method: "POST", cookie: ownerCookie,
  body: { email: `admin-${suffix}@example.test`, role: "admin" }
});
await expectStatus(adminInvite, 201, "owner creates admin invitation");
const adminAccepted = await request("/api/invitations/accept", {
  method: "POST",
  body: { token: adminInvite.data.invitation.token, fullName: "Admin Test", password }
});
await expectStatus(adminAccepted, 200, "accept admin invitation");
const adminCookie = cookieFrom(adminAccepted);

const team = await request("/api/team", { cookie: ownerCookie });
await expectStatus(team, 200, "list team");
const cleaner = team.data.members.find(member => member.email === `cleaner-${suffix}@example.test`);
assert.ok(cleaner, "New cleaner must appear in the team");
const adminMember = team.data.members.find(member => member.email === `admin-${suffix}@example.test`);
const ownerMember = team.data.members.find(member => member.role === "owner");
assert.ok(adminMember && ownerMember, "Admin and owner memberships must appear in the team");

const adminPromoteDenied = await request("/api/team/" + cleaner.membership_id, {
  method: "PATCH", cookie: adminCookie, body: { role: "admin" }
});
await expectStatus(adminPromoteDenied, 403, "admin cannot grant admin role");
const adminRemoveOwnerDenied = await request("/api/team/" + ownerMember.membership_id, {
  method: "DELETE", cookie: adminCookie
});
await expectStatus(adminRemoveOwnerDenied, 403, "admin cannot remove owner");
const adminRemoveAdminDenied = await request("/api/team/" + adminMember.membership_id, {
  method: "DELETE", cookie: adminCookie
});
await expectStatus(adminRemoveAdminDenied, 403, "admin cannot remove another admin");
const adminInviteAdminDenied = await request("/api/invitations", {
  method: "POST", cookie: adminCookie,
  body: { email: `second-admin-${suffix}@example.test`, role: "admin" }
});
await expectStatus(adminInviteAdminDenied, 403, "admin cannot invite another admin");

const forbiddenCustomers = await request("/api/customers", { cookie: cleanerCookie });
await expectStatus(forbiddenCustomers, 403, "cleaner cannot access CRM");
const managerTeam = await request("/api/team", { cookie: managerCookie });
await expectStatus(managerTeam, 403, "manager cannot access team directory");
const managerAssignees = await request("/api/team/assignees", { cookie: managerCookie });
await expectStatus(managerAssignees, 200, "manager can load limited cleaner assignees");
assert.ok(managerAssignees.data.assignees.some(member => member.membership_id === cleaner.membership_id), "Manager must see active cleaner assignees without full team access");
const managerInvitationList = await request("/api/invitations/list", { cookie: managerCookie });
await expectStatus(managerInvitationList, 403, "manager cannot list invitations");
const cleanerInvitationList = await request("/api/invitations/list", { cookie: cleanerCookie });
await expectStatus(cleanerInvitationList, 403, "cleaner cannot list invitations");
const managerRoleChangeDenied = await request("/api/team/" + cleaner.membership_id, {
  method: "PATCH", cookie: managerCookie, body: { role: "manager" }
});
await expectStatus(managerRoleChangeDenied, 403, "manager cannot change team roles");
const managerRemovalDenied = await request("/api/team/" + cleaner.membership_id, {
  method: "DELETE", cookie: managerCookie
});
await expectStatus(managerRemovalDenied, 403, "manager cannot remove team members");
const managerInviteDenied = await request("/api/invitations", {
  method: "POST", cookie: managerCookie,
  body: { email: `unauthorized-${suffix}@example.test`, role: "cleaner" }
});
await expectStatus(managerInviteDenied, 403, "manager cannot invite staff");
const managerSettingsDenied = await request("/api/settings", {
  method: "PUT", cookie: managerCookie,
  body: { settings: { rates: { regular: 100, general: 150, after: 180 }, extras: { windows: 100, fridge: 200, oven: 200, balcony: 100, ironing: 100, supplies: 150 }, profile: { company: "X", phone: "", city: "", validDays: 7 } } }
});
await expectStatus(managerSettingsDenied, 403, "manager cannot change company settings");
const managerCreatedOrder = await request("/api/orders", {
  method: "POST", cookie: managerCookie,
  body: { customerId: customer.data.customer.id, amountRub: 3200, address: "Manager-created test order" }
});
await expectStatus(managerCreatedOrder, 201, "manager can create company orders");
const managerOrders = await request("/api/orders", { cookie: managerCookie });
await expectStatus(managerOrders, 200, "manager can list company orders");
assert.ok(managerOrders.data.orders.some(item => item.id === managerCreatedOrder.data.order.id), "Manager must see orders in their active company");
const managerSchedulesOrder = await request("/api/orders/" + managerCreatedOrder.data.order.id, {
  method: "PATCH", cookie: managerCookie, body: { status: "scheduled" }
});
await expectStatus(managerSchedulesOrder, 200, "manager can update operational order status");

const updatedCustomer = await request("/api/customers/" + customer.data.customer.id, {
  method: "PATCH", cookie: ownerCookie,
  body: { name: "Integration Customer Updated", phone: "+79991112233" }
});
await expectStatus(updatedCustomer, 200, "update customer");
const customerList = await request("/api/customers", { cookie: ownerCookie });
await expectStatus(customerList, 200, "list company customers");
assert.ok(customerList.data.customers.some(item => item.id === customer.data.customer.id && item.name === "Integration Customer Updated"), "Updated customer must appear in company CRM");
const deletableCustomer = await request("/api/customers", {
  method: "POST", cookie: ownerCookie,
  body: { name: "Customer deletion permission test" }
});
await expectStatus(deletableCustomer, 201, "create customer for deletion permission test");
const managerCustomerDeleteDenied = await request("/api/customers/" + deletableCustomer.data.customer.id, {
  method: "DELETE", cookie: managerCookie
});
await expectStatus(managerCustomerDeleteDenied, 403, "manager cannot delete customers");
const ownerCustomerDelete = await request("/api/customers/" + deletableCustomer.data.customer.id, {
  method: "DELETE", cookie: ownerCookie
});
await expectStatus(ownerCustomerDelete, 200, "owner can delete customer");

const quote = await request("/api/quotes", {
  method: "POST", cookie: ownerCookie,
  body: { customerId: customer.data.customer.id, cleaningType: "general", areaM2: 85, amountRub: 12500, validUntil: "2027-03-01", calculation: { rooms: 3 } }
});
await expectStatus(quote, 201, "save quote");
for (const invalidCalculation of [[], "not-an-object", 42]) {
  const invalidQuote = await request("/api/quotes", {
    method: "POST", cookie: ownerCookie,
    body: { cleaningType: "general", areaM2: 40, amountRub: 6000, calculation: invalidCalculation }
  });
  await expectStatus(invalidQuote, 400, "reject non-object quote calculation data");
}
const invalidQuoteDate = await request("/api/quotes", {
  method: "POST", cookie: ownerCookie,
  body: { cleaningType: "general", areaM2: 40, amountRub: 6000, validUntil: "2026-02-30" }
});
await expectStatus(invalidQuoteDate, 400, "reject invalid quote expiry date");
const quoteHistory = await request("/api/quotes", { cookie: ownerCookie });
await expectStatus(quoteHistory, 200, "load quote history");
assert.ok(quoteHistory.data.quotes.some(item => item.id === quote.data.quote.id), "Saved quote must appear in company history");

const createdOrder = await request("/api/orders", {
  method: "POST", cookie: ownerCookie,
  body: { customerId: customer.data.customer.id, quoteId: quote.data.quote.id, assignedTo: cleaner.membership_id, amountRub: 12500, address: "Test address", scheduledAt: "2027-03-01T10:00" }
});
const invalidScheduledOrder = await request("/api/orders", {
  method: "POST", cookie: ownerCookie,
  body: { amountRub: 1000, scheduledAt: "2026-02-30T10:00" }
});
await expectStatus(invalidScheduledOrder, 400, "reject invalid scheduled order date");
await expectStatus(createdOrder, 201, "create assigned order");
const invalidReschedule = await request("/api/orders/" + createdOrder.data.order.id, {
  method: "PATCH", cookie: ownerCookie, body: { scheduledAt: "2026-02-30T10:00" }
});
await expectStatus(invalidReschedule, 400, "reject invalid rescheduled date");
const orderId = createdOrder.data.order.id;

const ownerSchedules = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: ownerCookie, body: { status: "scheduled" }
});

await expectStatus(ownerSchedules, 200, "schedule order");
const clearSchedule = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: ownerCookie, body: { scheduledAt: "" }
});
await expectStatus(clearSchedule, 200, "clear order schedule");
const ordersAfterClear = await request("/api/orders", { cookie: ownerCookie });
assert.equal(ordersAfterClear.data.orders.find(item => item.id === orderId).scheduled_at, null, "An explicitly cleared schedule must be stored as null");
const clearOptionalFields = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: ownerCookie, body: { address: "", notes: "" }
});
await expectStatus(clearOptionalFields, 200, "clear order address and notes");
const ordersAfterFieldClear = await request("/api/orders", { cookie: ownerCookie });
const clearedOrder = ordersAfterFieldClear.data.orders.find(item => item.id === orderId);
assert.equal(clearedOrder.address, null, "An explicitly cleared address must be stored as null");
assert.equal(clearedOrder.notes, null, "Explicitly cleared notes must be stored as null");
const restoreSchedule = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: ownerCookie, body: { scheduledAt: "2027-03-01T10:00" }
});
await expectStatus(restoreSchedule, 200, "restore order schedule");

const cleanerOrders = await request("/api/orders", { cookie: cleanerCookie });
await expectStatus(cleanerOrders, 200, "cleaner order list");
assert.equal(cleanerOrders.data.orders.length, 1, "Cleaner sees only their assigned order");
assert.equal(cleanerOrders.data.orders[0].id, orderId);
const cleanerCannotCancel = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: cleanerCookie, body: { status: "cancelled" }
});
await expectStatus(cleanerCannotCancel, 409, "cleaner cannot cancel an assigned order");
const cleanerCannotEditOrderFields = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: cleanerCookie, body: { address: "Unauthorized address change" }
});
await expectStatus(cleanerCannotEditOrderFields, 409, "cleaner cannot edit order details");
const verifyUnchangedOrder = await request("/api/orders", { cookie: ownerCookie });
assert.equal(verifyUnchangedOrder.data.orders.find(item => item.id === orderId).address, null, "Rejected cleaner edit must not change the already-cleared order address");
const unassignedOrder = await request("/api/orders", {
  method: "POST", cookie: ownerCookie,
  body: { amountRub: 700, address: "Unassigned test order" }
});
await expectStatus(unassignedOrder, 201, "create unassigned order");
const cleanerCannotAccessUnassigned = await request("/api/orders/" + unassignedOrder.data.order.id, {
  method: "PATCH", cookie: cleanerCookie, body: { status: "in_progress" }
});
await expectStatus(cleanerCannotAccessUnassigned, 403, "cleaner cannot update an unassigned order");

const invalidSkip = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: cleanerCookie, body: { status: "completed" }
});
await expectStatus(invalidSkip, 409, "cleaner cannot skip in-progress status");

const start = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: cleanerCookie, body: { status: "in_progress" }
});
await expectStatus(start, 200, "cleaner starts order");
const finish = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: cleanerCookie, body: { status: "completed" }
});
await expectStatus(finish, 200, "cleaner completes order");

// A cleaner must immediately lose the ability to advance an order after a
// manager removes the assignment, even if the cleaner previously had access.
const reassignedOrder = await request("/api/orders", {
  method: "POST", cookie: ownerCookie,
  body: { assignedTo: cleaner.membership_id, amountRub: 900, address: "Reassignment race test" }
});
await expectStatus(reassignedOrder, 201, "create order for reassignment test");
const releaseAssignment = await request("/api/orders/" + reassignedOrder.data.order.id, {
  method: "PATCH", cookie: ownerCookie, body: { assignedTo: null }
});
await expectStatus(releaseAssignment, 200, "owner removes cleaner assignment");
const formerCleanerUpdate = await request("/api/orders/" + reassignedOrder.data.order.id, {
  method: "PATCH", cookie: cleanerCookie, body: { status: "in_progress" }
});
await expectStatus(formerCleanerUpdate, 403, "former assignee cannot update released order");

const pendingOrder = await request("/api/orders", {
  method: "POST", cookie: ownerCookie,
  body: { customerId: customer.data.customer.id, assignedTo: cleaner.membership_id, amountRub: 5000, address: "Pending test address" }
});
await expectStatus(pendingOrder, 201, "create pending order for cleaner removal test");
const removeCleaner = await request("/api/team/" + cleaner.membership_id, {
  method: "DELETE", cookie: ownerCookie
});
await expectStatus(removeCleaner, 200, "owner disables cleaner membership");
const disabledCleanerSession = await request("/api/auth/me", { cookie: cleanerCookie });
await expectStatus(disabledCleanerSession, 401, "disabled cleaner session is immediately rejected");
const ordersAfterRemoval = await request("/api/orders", { cookie: ownerCookie });
await expectStatus(ordersAfterRemoval, 200, "owner can still access orders after cleaner removal");
const releasedOrder = ordersAfterRemoval.data.orders.find(item => item.id === pendingOrder.data.order.id);
assert.equal(releasedOrder.assigned_to, null, "Removing cleaner must release their active assignments");
const assignDisabledCleaner = await request("/api/orders", {
  method: "POST", cookie: ownerCookie,
  body: { assignedTo: cleaner.membership_id, amountRub: 650, address: "Disabled cleaner assignment test" }
});
await expectStatus(assignDisabledCleaner, 404, "cannot create order assigned to disabled cleaner");
const updateDisabledCleanerAssignment = await request("/api/orders/" + unassignedOrder.data.order.id, {
  method: "PATCH", cookie: ownerCookie, body: { assignedTo: cleaner.membership_id }
});
await expectStatus(updateDisabledCleanerAssignment, 409, "cannot assign disabled cleaner to existing order");

const secondOwner = await request("/api/auth/register", {
  method: "POST",
  body: { email: `other-${suffix}@example.test`, password, fullName: "Other Owner", companyName: "Other Company " + suffix }
});
await expectStatus(secondOwner, 201, "second company registration");
const otherCookie = cookieFrom(secondOwner);
const isolatedCustomers = await request("/api/customers", { cookie: otherCookie });
await expectStatus(isolatedCustomers, 200, "second company CRM");
const isolatedInvitations = await request("/api/invitations/list", { cookie: otherCookie });
await expectStatus(isolatedInvitations, 200, "second company invitation list");
assert.equal(isolatedInvitations.data.invitations.length, 0, "Invitation list must be scoped to the active company");
assert.equal(isolatedCustomers.data.customers.length, 0, "Tenant must not see another company's customers");
const isolatedTeam = await request("/api/team", { cookie: otherCookie });
await expectStatus(isolatedTeam, 200, "second company team directory");
assert.equal(isolatedTeam.data.members.length, 1, "Tenant team directory must contain only its own owner");
const crossTenantTeamUpdate = await request("/api/team/" + cleaner.membership_id, {
  method: "PATCH", cookie: otherCookie, body: { role: "manager" }
});
await expectStatus(crossTenantTeamUpdate, 404, "tenant cannot change another company's membership");
const crossTenantTeamDelete = await request("/api/team/" + cleaner.membership_id, {
  method: "DELETE", cookie: otherCookie
});
await expectStatus(crossTenantTeamDelete, 404, "tenant cannot disable another company's membership");
const crossTenantCustomerDelete = await request("/api/customers/" + customer.data.customer.id, {
  method: "DELETE", cookie: otherCookie
});
await expectStatus(crossTenantCustomerDelete, 404, "tenant cannot delete another company's customer");
const otherSettingsBefore = await request("/api/settings", { cookie: otherCookie });
await expectStatus(otherSettingsBefore, 200, "second company settings");
assert.deepEqual(otherSettingsBefore.data.settings, {}, "Tenant must not see another company's settings");
const otherSettings = {
  rates: { regular: 200, general: 250, after: 300 },
  extras: { windows: 20, fridge: 30, oven: 40, balcony: 50, ironing: 60, supplies: 70 },
  profile: { company: "Other tenant", phone: "", city: "", validDays: 7 }
};
const otherSettingsSaved = await request("/api/settings", { method: "PUT", cookie: otherCookie, body: { settings: otherSettings } });
await expectStatus(otherSettingsSaved, 200, "save second company settings independently");
const originalSettingsStillIsolated = await request("/api/settings", { cookie: ownerCookie });
await expectStatus(originalSettingsStillIsolated, 200, "read first company settings after second tenant update");
assert.deepEqual(originalSettingsStillIsolated.data.settings, {}, "Second tenant settings update must not affect first tenant");
const crossTenantCustomerUpdate = await request("/api/customers/" + customer.data.customer.id, {
  method: "PATCH", cookie: otherCookie,
  body: { name: "Cross-tenant attack", phone: "", email: "", address: "", notes: "" }
});
await expectStatus(crossTenantCustomerUpdate, 404, "tenant cannot update another company's customer");

 
const crossTenantQuoteRead = await request("/api/quotes", { cookie: otherCookie });
await expectStatus(crossTenantQuoteRead, 200, "second company quote history");
assert.equal(crossTenantQuoteRead.data.quotes.length, 0, "Tenant must not see another company's quotes");
const crossTenantQuoteCreate = await request("/api/quotes", {
  method: "POST", cookie: otherCookie,
  body: { customerId: null, cleaningType: "general", areaM2: 50, amountRub: 7000, calculation: { rooms: 2 } }
});
await expectStatus(crossTenantQuoteCreate, 201, "create quote in second company");

const otherCompanyAssignees = await request("/api/team/assignees", { cookie: otherCookie });
await expectStatus(otherCompanyAssignees, 200, "second company cleaner assignees");
assert.equal(otherCompanyAssignees.data.assignees.length, 0, "Tenant must not see another company's cleaner assignees");
const crossTenantAssigneeCreate = await request("/api/orders", {
  method: "POST", cookie: otherCookie,
  body: { assignedTo: cleaner.membership_id, amountRub: 1100 }
});
await expectStatus(crossTenantAssigneeCreate, 404, "tenant cannot assign another company's cleaner on order creation");
const crossTenantOrderRead = await request("/api/orders", { cookie: otherCookie });
await expectStatus(crossTenantOrderRead, 200, "second company order list");
assert.equal(crossTenantOrderRead.data.orders.length, 0, "Tenant must not see another company's orders");
const otherCompanyOrder = await request("/api/orders", {
  method: "POST", cookie: otherCookie,
  body: { amountRub: 1200 }
});
await expectStatus(otherCompanyOrder, 201, "create second-company order for assignment isolation test");
const crossTenantAssigneeUpdate = await request("/api/orders/" + otherCompanyOrder.data.order.id, {
  method: "PATCH", cookie: otherCookie,
  body: { assignedTo: cleaner.membership_id }
});
await expectStatus(crossTenantAssigneeUpdate, 404, "tenant cannot assign another company's cleaner to an existing order");
const crossTenantOrderUpdate = await request("/api/orders/" + orderId, {
  method: "PATCH", cookie: otherCookie, body: { status: "cancelled" }
});
await expectStatus(crossTenantOrderUpdate, 404, "tenant cannot update another company's order");
const crossTenantQuoteReference = await request("/api/orders", {
  method: "POST", cookie: otherCookie,
  body: { quoteId: quote.data.quote.id, amountRub: 1000 }
});
await expectStatus(crossTenantQuoteReference, 404, "tenant cannot create an order from another company's quote");
const inviteExistingOwner = await request("/api/invitations", {
  method: "POST", cookie: otherCookie,
  body: { email: `owner-${suffix}@example.test`, role: "manager" }
});
await expectStatus(inviteExistingOwner, 201, "invite existing account to second company");
const switchInvite = await request("/api/invitations/accept", {
  method: "POST", cookie: ownerCookie,
  body: { token: inviteExistingOwner.data.invitation.token }
});
await expectStatus(switchInvite, 200, "existing user accepts second-company invitation");
const switchedMe = await request("/api/auth/me", { cookie: ownerCookie });
await expectStatus(switchedMe, 200, "session uses newly joined company");
assert.equal(switchedMe.data.company.id, secondOwner.data.company.id);
const switchBack = await request("/api/auth/company", {
  method: "POST", cookie: ownerCookie, body: { companyId: owner.data.company.id }
});
await expectStatus(switchBack, 200, "switch active company");
const backMe = await request("/api/auth/me", { cookie: ownerCookie });
assert.equal(backMe.data.company.id, owner.data.company.id, "active company can be switched back");

const settings = {
  rates: { regular: 100, general: 150, after: 180 },
  extras: { windows: 100, fridge: 200, oven: 200, balcony: 100, ironing: 100, supplies: 150 },
  profile: { company: "Integration", phone: "+79990000000", city: "Saint Petersburg", validDays: 14 }
};
const savedSettings = await request("/api/settings", {
  method: "PUT", cookie: ownerCookie, body: { settings }
});
await expectStatus(savedSettings, 200, "save company settings");
for (const [label, invalidSettings] of [
  ["rates array", { ...settings, rates: [] }],
  ["extras array", { ...settings, extras: [] }],
  ["profile array", { ...settings, profile: [] }],
  ["numeric string rate", { ...settings, rates: { ...settings.rates, regular: "100" } }],
  ["numeric string extra", { ...settings, extras: { ...settings.extras, windows: "100" } }],
  ["numeric string validity", { ...settings, profile: { ...settings.profile, validDays: "14" } }]
]) {
  const invalidSettingsResult = await request("/api/settings", {
    method: "PUT", cookie: ownerCookie, body: { settings: invalidSettings }
  });
  await expectStatus(invalidSettingsResult, 400, "reject " + label);
}
const loadedSettings = await request("/api/settings", { cookie: ownerCookie });
await expectStatus(loadedSettings, 200, "load company settings");
assert.deepEqual(loadedSettings.data.settings, settings, "Company settings round-trip");

for (let attempt = 0; attempt < 11; attempt++) {
  const invalid = await request("/api/invitations/accept", {
    method: "POST", ip: "203.0.113.42",
    body: { token: "invalid-invitation-token-value-0000000000000000" }
  });
  if (attempt < 10) await expectStatus(invalid, 410, "invalid invitation rejected");
  else await expectStatus(invalid, 429, "invitation acceptance rate limited");
}

const csrfRejected = await fetch(base + "/api/customers", {
  method: "POST",
  headers: { "content-type": "application/json", cookie: ownerCookie, origin: "https://attacker.example" },
  body: JSON.stringify({ name: "Cross-origin attempt" }),
  redirect: "manual"
});
await expectStatus({ status: csrfRejected.status, data: {} }, 403, "reject cross-origin state change");

const logout = await request("/api/auth/logout", { method: "POST", cookie: cookieFrom(login) });
await expectStatus(logout, 200, "logout");
const afterLogout = await request("/api/auth/me", { cookie: cookieFrom(login) });
await expectStatus(afterLogout, 401, "logout invalidates session");

const missingEmailConfig = await request("/api/auth/password/forgot", {
  method: "POST",
  body: { email: "someone@example.test" }
});
await expectStatus(missingEmailConfig, 503, "password reset requires configured email delivery");
const invalidResetToken = await request("/api/auth/password/reset", {
  method: "POST",
  body: { token: "invalid-reset-token-value-00000000000000000000000000000000", password: "New-test-password-2026!" }
});
await expectStatus(invalidResetToken, 410, "reject invalid password reset token");

const health = await request("/api/health");
await expectStatus(health, 200, "D1 health");
assert.equal(health.data.schema, "ready");

console.log("PASS: registration, sessions, invitations, role-specific team access, manager restrictions, customer and quote APIs, order lifecycle, cross-tenant isolation, company switching, company settings, rate limits and D1 health");
