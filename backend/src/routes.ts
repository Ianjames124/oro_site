/**
 * The route table.
 *
 * Paths and methods are the ones the existing web and mobile clients already
 * call, recovered from the legacy route map and dispatcher, so both apps keep
 * working against this backend with only their API base URL changed. New
 * routes are added alongside them, never in place of them.
 *
 * Authorization is declared here, next to each route, so it is readable in one
 * place: `requireAuth` for a signed-in account, `requireAdmin` for staff, and
 * `requireVerifiedResident` where a resident must be verified to act.
 */
import { Hono } from "hono";
import {
  loadSession,
  requireAdmin,
  requireAuth,
  requireCapability,
  requireServiceAccess,
  type AppEnv,
} from "./middleware/auth.ts";
import { ensureCsrfSeed, issueCsrfToken, verifyCsrf } from "./middleware/csrf.ts";
import { announceChanges } from "./middleware/realtime.ts";
import * as auth from "./http/controllers/authController.ts";
import * as appointments from "./http/controllers/appointmentController.ts";
import * as complaints from "./http/controllers/complaintController.ts";
import * as documents from "./http/controllers/documentController.ts";
import * as masterlistImport from "./http/controllers/masterlistImportController.ts";
import * as residents from "./http/controllers/residentController.ts";
import * as sms from "./http/controllers/smsController.ts";
import * as system from "./http/controllers/systemController.ts";
import * as verification from "./http/controllers/verificationController.ts";
import * as orobotController from "./http/controllers/orobotController.ts";
import { checkDatabaseHealth } from "./database/pool.ts";
import { ok } from "./http/respond.ts";

export function registerRoutes(app: Hono<AppEnv>): void {
  // Every request resolves its session first: the guards below depend on it,
  // and public routes still benefit from knowing who is calling.
  app.use("*", loadSession);
  // Minting the seed on every request means the clients can fetch a token
  // before signing in, which login and password recovery both need.
  app.use("*", async (c, next) => {
    ensureCsrfSeed(c);
    await next();
  });
  // Only state-changing methods are checked; a GET never mutates anything.
  app.use("*", verifyCsrf);
  app.use("*", announceChanges);

  // -- Public ------------------------------------------------------------------

  app.get("/health", async (c) => {
    const health = await checkDatabaseHealth();
    return c.json({ ok: health.ok, postgres: health }, health.ok ? 200 : 503);
  });

  app.get("/csrf-token", (c) =>
    ok(c, { csrf_token: issueCsrfToken(c) }, "Request security token loaded."),
  );

  app.post("/register", auth.register);
  app.post("/register/email-otp/request", auth.requestRegistrationOtp);
  app.post("/register/email-otp/verify", auth.verifyRegistrationOtp);
  app.post("/login", auth.login);
  app.post("/logout", auth.logout);
  app.post("/admin/auth/verify-otp", auth.verifyAdminOtp);
  app.post("/admin/auth/resend-otp", auth.resendAdminOtp);
  app.post("/password/recovery/request", auth.requestPasswordRecovery);
  app.post("/password/recovery/verify", auth.verifyPasswordRecovery);
  app.post("/password/recovery/complete", auth.completePasswordRecovery);

  // Guest OCR for the registration form. It never accepts an account id.
  app.post("/ocr/register-extract-id", system.registerExtractId);
  app.post("/ocr/read-id", system.readId);

  // Public notices residents see before signing in.
  app.get("/announcements", system.listPublishedAnnouncements);
  app.get("/documents/types", documents.getDocumentTypes);

  // Reports the caller's own registration state; answers guests harmlessly.
  app.get("/registration/status", verification.registrationStatus);

  // -- Signed in ----------------------------------------------------------------

  app.get("/me", requireAuth, auth.me);
  app.post("/profile/change-password", requireAuth, auth.changePassword);
  app.get("/profile", requireAuth, system.getOwnProfile);
  app.post("/profile/update", requireAuth, system.updateOwnProfile);
  app.post("/profile/photo", requireAuth, system.uploadPhoto);
  app.post("/profile/photo/remove", requireAuth, system.removePhoto);
  app.get("/profile/photo", requireAuth, system.servePhoto);

  // OroBot: rule-based, read-only virtual assistant. Answers from live service data; stores nothing.
  app.post("/services/assistant", requireAuth, orobotController.ask);

  app.get("/notifications/my", requireAuth, system.myNotifications);
  app.get("/notifications/my/unread-count", requireAuth, system.myUnreadCount);
  app.post("/notifications/my/read-all", requireAuth, system.markAllMyNotificationsRead);
  app.get("/notifications/my/:id", requireAuth, system.myNotification);
  app.post("/notifications/my/:id/read", requireAuth, system.markMyNotificationRead);
  app.get("/verification/status", requireAuth, verification.status);
  app.get("/verification/status/:id", requireAuth, verification.status);
  app.get("/verification/timeline", requireAuth, verification.timeline);
  app.get("/verification/timeline/:id", requireAuth, verification.timeline);
  app.get("/resident/profile", requireAuth, residents.getResidentProfile);
  app.get("/resident/profile/:id", requireAuth, residents.getResidentProfile);

  // Identity evidence and OCR for a signed-in resident.
  app.post("/face/verify", requireAuth, verification.verify);
  app.post("/ocr/extract-id", requireAuth, system.extractId);

  // -- Verified residents ---------------------------------------------------------
  // These create records the barangay must act on, so the account must be a
  // verified resident (an administrator passes the same guard).

  app.post("/documents/request", requireCapability("document_requests"), documents.submitRequest);
  app.post("/document/create", requireCapability("document_requests"), documents.submitRequest);
  app.get("/documents/my-requests", requireServiceAccess("document_requests"), documents.getMyRequests);
  app.get("/documents/my-requests/:id", requireServiceAccess("document_requests"), documents.getMyRequests);
  app.get("/documents/history", requireServiceAccess("document_requests"), documents.getStatusHistory);
  app.get("/document/user/:id", requireServiceAccess("document_requests"), documents.getUserRequests);
  app.get("/document/:id", requireServiceAccess("document_requests"), documents.getRequestDetail);
  app.get("/document/:id/receipt", requireServiceAccess("document_requests"), documents.getReceipt);

  app.post("/appointment/create", requireCapability("appointments"), appointments.createAppointment);
  app.post("/appointment/cancel", requireServiceAccess("appointments"), appointments.cancelAppointment);
  app.get("/appointment/user/:id", requireServiceAccess("appointments"), appointments.getUserAppointments);
  app.get("/appointment/availability", requireServiceAccess("appointments"), appointments.getAvailability);
  app.get("/appointment/settings", requireServiceAccess("appointments"), appointments.getSettings);
  app.get("/appointment/officials", requireServiceAccess("appointments"), appointments.getEligibleOfficials);
  app.get("/appointment/announcements", requireServiceAccess("appointments"), appointments.getAnnouncements);

  app.post("/complaint/create", requireCapability("complaints"), complaints.createComplaint);
  app.get("/complaint/user/:id", requireServiceAccess("complaints"), complaints.getUserComplaints);
  app.get("/complaint/mine", requireServiceAccess("complaints"), complaints.getMyComplaints);
  app.get("/complaint/mine/:id", requireServiceAccess("complaints"), complaints.getMyComplaint);
  app.get("/complaint/categories", requireServiceAccess("complaints"), complaints.getCategories);
  app.get("/complaint/image/:id", requireServiceAccess("complaints"), complaints.serveImage);
  app.post("/complaint/:id/evidence", requireServiceAccess("complaints"), complaints.attachEvidence);

  // -- Administrators ---------------------------------------------------------------

  // Documents
  app.get("/admin/documents/queue", requireAdmin, documents.getAdminQueue);
  app.get("/admin/documents/history", requireAdmin, documents.getAdminStatusHistory);
  app.get("/documents", requireAdmin, documents.getAllRequests);
  app.post("/admin/documents/approve", requireAdmin, documents.approveRequest);
  app.post("/admin/documents/:id/approve", requireAdmin, documents.approveRequest);
  app.post("/admin/documents/update-status", requireAdmin, documents.updateStatus);
  app.post("/admin/documents/:id/update-status", requireAdmin, documents.updateStatus);
  app.post("/document/update-status", requireAdmin, documents.updateStatus);
  app.post("/admin/document-request/create", requireAdmin, documents.createWalkInRequest);
  app.post("/admin/document-request/receipt", requireAdmin, documents.issueReceipt);
  app.post("/admin/document-request/verify-requester", requireAdmin, documents.verifyRequester);
  app.get("/admin/document-types", requireAdmin, documents.getAdminDocumentTypes);
  app.post("/admin/document-type/create", requireAdmin, documents.createDocumentType);
  app.post("/admin/document-type/update", requireAdmin, documents.updateDocumentType);
  app.post("/admin/document-type/status", requireAdmin, documents.updateDocumentTypeStatus);
  app.post("/admin/document-type/fee", requireAdmin, documents.publishFee);

  // Printable forms
  app.get("/admin/document-request/:id/clearance-pdf", requireAdmin, documents.clearancePdf);
  app.get("/admin/document-request/:id/certification-pdf", requireAdmin, documents.certificationPdf);
  app.get("/admin/document-request/:id/indigency-pdf", requireAdmin, documents.indigencyPdf);
  app.get(
    "/admin/document-request/:id/business-clearance-pdf",
    requireAdmin,
    documents.businessClearancePdf,
  );
  app.get("/admin/document-request/:id/clearance-preview", requireAdmin, documents.clearancePreview);

  // Appointments
  app.get("/appointments", requireAdmin, appointments.getAllAppointments);
  app.post("/appointment/update-status", requireAdmin, appointments.updateStatus);
  app.post("/appointment/walk-in", requireAdmin, appointments.createWalkInAppointment);
  app.post("/appointment/settings/update", requireAdmin, appointments.updateSettings);
  app.post("/appointment/announcement/create", requireAdmin, appointments.createAnnouncement);
  app.get("/admin/officials", requireAdmin, appointments.getAdminOfficials);
  app.post("/admin/officials/create", requireAdmin, appointments.createOfficial);
  app.post("/admin/officials/update", requireAdmin, appointments.updateOfficial);

  // Complaints
  app.get("/complaints", requireAdmin, complaints.getAllComplaints);
  app.get("/complaints/statistics", requireAdmin, complaints.getStatistics);
  app.get("/complaint/:id", requireAdmin, complaints.getComplaint);
  app.post("/complaint/update-status", requireAdmin, complaints.updateStatus);
  app.post("/complaint/respond", requireAdmin, complaints.respond);
  app.post("/admin/complaint/create", requireAdmin, complaints.createWalkInComplaint);

  // Residents and the masterlist
  app.get("/residents", requireAdmin, residents.getAllResidents);
  app.get("/resident/:id", requireAdmin, residents.getResident);
  app.post("/admin/resident/create", requireAdmin, residents.createResident);
  app.post("/admin/resident/update", requireAdmin, residents.updateResident);
  app.post("/admin/resident/status", requireAdmin, residents.changeStatus);
  app.get("/admin/residents/:id/documents", requireAdmin, documents.getResidentDocuments);
  app.get("/admin/residents/:id/appointments", requireAdmin, appointments.getResidentAppointments);
  app.get("/admin/residents/:id/complaints", requireAdmin, complaints.getResidentComplaints);
  app.get("/admin/masterlist/export", requireAdmin, residents.exportMasterlist);
  // Importing a resident list. The file and its corrections stay in memory, for the administrator who chose it, and only
  // the last step (confirm) saves anything.
  app.get("/admin/masterlist-import", requireAdmin, masterlistImport.info);
  app.post("/admin/masterlist-import", requireAdmin, masterlistImport.uploadLimit, masterlistImport.upload);
  app.get("/admin/masterlist-import/:id/rows", requireAdmin, masterlistImport.rows);
  app.get("/admin/masterlist-import/:id/columns", requireAdmin, masterlistImport.columns);
  app.get("/admin/masterlist-import/results/:reference", requireAdmin, masterlistImport.result);
  app.get("/admin/masterlist-import/results/:reference/file", requireAdmin, masterlistImport.resultFile);
  app.get("/admin/masterlist-import/files/:name", requireAdmin, masterlistImport.template);
  app.post("/admin/masterlist-import/history", requireAdmin, masterlistImport.history);
  app.get("/admin/masterlist-import/:id/status", requireAdmin, masterlistImport.status);
  app.post("/admin/masterlist-import/:id/review/file", requireAdmin, masterlistImport.download);
  app.post("/admin/masterlist-import/:id/review", requireAdmin, masterlistImport.startReview);
  app.post("/admin/masterlist-import/:id/review/rows", requireAdmin, masterlistImport.reviewRows);
  app.get("/admin/masterlist-import/:id/review/rows/:row", requireAdmin, masterlistImport.reviewRow);
  app.post("/admin/masterlist-import/:id/review/rows/:row", requireAdmin, masterlistImport.changeRow);
  app.post("/admin/masterlist-import/:id/review/bulk", requireAdmin, masterlistImport.changeRows);
  app.post("/admin/masterlist-import/:id/review/final", requireAdmin, masterlistImport.finalSummary);
  app.post("/admin/masterlist-import/:id/import", requireAdmin, masterlistImport.confirm);
  app.delete("/admin/masterlist-import/:id", requireAdmin, masterlistImport.close);
  app.get("/admin/residents/:id/verification-code", requireAdmin, verification.codeStatus);
  app.post("/admin/residents/:id/verification-code", requireAdmin, verification.issueCode);
  app.post("/admin/residents/:id/verification-code/revoke", requireAdmin, verification.revokeCode);
  app.get("/admin/enrichment-proposals", requireAdmin, residents.getEnrichmentProposals);
  app.post("/admin/enrichment/approve", requireAdmin, residents.approveEnrichment);
  app.post("/admin/enrichment/reject", requireAdmin, residents.rejectEnrichment);

  // Verification review
  app.get("/face/queue", requireAdmin, verification.queue);
  app.get("/face/recent", requireAdmin, verification.recent);
  app.get("/face/analytics", requireAdmin, verification.analyticsSummary);
  app.get("/face/detail/:id", requireAdmin, verification.detail);
  app.get("/face/selfie/:id", requireAdmin, verification.serveSelfie);
  app.get("/face/id-image/:id", requireAdmin, verification.serveGovernmentId);
  app.get("/face/review/registration-context", requireAdmin, verification.resolutionContext);
  app.get("/face/review/records", requireAdmin, verification.searchRecords);
  app.post("/face/review/begin", requireAdmin, verification.begin);
  app.post("/face/review/approve", requireAdmin, verification.approve);
  app.post("/face/review/reject", requireAdmin, verification.reject);
  app.post("/face/review/resolve-registration", requireAdmin, verification.resolveRegistration);

  // Disputes over name-only approvals
  app.get("/admin/auto-approvals", requireAdmin, verification.autoApprovals);
  app.post("/admin/auto-approval/suspend", requireAdmin, verification.suspend);
  app.post("/admin/auto-approval/reinstate", requireAdmin, verification.reinstate);
  app.post("/admin/auto-approval/release", requireAdmin, verification.release);

  // OCR records
  app.get("/ocr/analytics", requireAdmin, system.ocrAnalytics);
  app.get("/ocr/recent", requireAdmin, system.ocrRecent);
  app.get("/ocr/detail/:id", requireAdmin, system.ocrDetail);

  // Notifications
  app.get("/notifications", requireAdmin, system.listNotifications);
  app.get("/notifications/analytics", requireAdmin, system.notificationAnalytics);
  app.get("/notifications/recent", requireAdmin, system.recentNotifications);
  app.get("/notifications/scheduled", requireAdmin, system.scheduledNotifications);
  app.get("/notifications/detail/:id", requireAdmin, system.notificationDetail);
  app.post("/notifications/retry", requireAdmin, system.retryNotification);
  app.post("/notifications/schedule", requireAdmin, system.scheduleNotification);
  // Text messages (Semaphore)
  app.get("/notifications/sms", requireAdmin, sms.listMessages);
  app.get("/notifications/sms/status", requireAdmin, sms.status);
  app.post("/notifications/sms/retry", requireAdmin, sms.retryMessage);

  // Alerts
  app.get("/admin/alerts", requireAdmin, system.listAlerts);
  app.post("/admin/alerts/read", requireAdmin, system.markAlertRead);

  // Announcements
  app.get("/admin/announcements", requireAdmin, system.listAllAnnouncements);
  app.post("/admin/announcement/create", requireAdmin, system.createAnnouncement);
  app.post("/admin/announcement/update", requireAdmin, system.updateAnnouncement);
  app.post("/admin/announcement/status", requireAdmin, system.updateAnnouncementStatus);

  // Dashboards and reports
  app.get("/admin/dashboard", requireAdmin, system.dashboard);
  app.get("/admin/statistics/appointments", requireAdmin, system.appointmentStatistics);
  app.get("/admin/statistics/documents", requireAdmin, system.documentStatistics);
  app.get("/admin/statistics/financial", requireAdmin, system.financialStatistics);
  app.get("/admin/reports", requireAdmin, system.systemReport);
  app.get("/admin/recent-activity", requireAdmin, system.recentActivity);

  // Activity log
  app.get("/admin/activity-logs", requireAdmin, system.activityLogs);
  app.get("/admin/activity-logs/summary", requireAdmin, system.activityLogSummary);
  app.get("/admin/activity-logs/:id", requireAdmin, system.activityLogDetail);

  // Demonstration identities (read-only)

  // A route list, so an operator can see what this deployment serves.
  app.get("/", (c) =>
    ok(
      c,
      {
        service: "OroConnect API",
        documentation: "docs/API_DOCUMENTATION.md",
      },
      "OroConnect API.",
    ),
  );
}
