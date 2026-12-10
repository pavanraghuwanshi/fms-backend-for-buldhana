const express = require("express");
const { authenticateToken } = require("../middleware/authMiddleware");
const upload = require("../middleware/upload");
const whatsappController = require("../controller/whatsappController");

const router = express.Router();

// Meta Cloud API Webhooks (public endpoints called by Meta)
router.get("/webhook", whatsappController.verifyWebhook);
router.post("/webhook", whatsappController.handleWebhook);

// Protected app endpoints
router.get("/access", authenticateToken, whatsappController.getWhatsAppAccess);
router.get("/config", authenticateToken, whatsappController.getWhatsAppConfig);
router.put("/config", authenticateToken, whatsappController.upsertWhatsAppConfig);
router.get("/stages", authenticateToken, whatsappController.getSupportedStages);
router.get("/logs", authenticateToken, whatsappController.getMessageLogs);
router.get(
  "/consignment/:builtyId/logs",
  authenticateToken,
  whatsappController.getBuiltyMessageLogs
);
router.post("/test", authenticateToken, whatsappController.sendTestMessage);
router.post(
  "/consignment/:builtyId/notify",
  authenticateToken,
  upload.single("pdf"),
  whatsappController.notifyConsignmentStage
);

module.exports = router;
