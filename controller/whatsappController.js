const Builty = require("../model/builtyModel");
const Driver = require("../model/driverModel");
const WhatsAppConfig = require("../model/whatsappConfigModel");
const { encrypt, decrypt } = require("../utils/crypto");
const {
  CONSIGNMENT_STAGES,
  getConfig,
  resolveWhatsAppConfig,
  sendTextMessage,
  sendTemplateMessage,
  sendConsignmentLifecycleNotification,
} = require("../services/whatsappService");

const ROLE_TYPE_TO_MODEL = {
  school: "School",
  branch: "Branch",
  branchGroup: "BranchGroup",
  School: "School",
  Branch: "Branch",
  BranchGroup: "BranchGroup",
};

function maskToken(token) {
  if (!token) return "";
  const str = String(token).trim();
  if (str.length <= 6) return "••••••";
  return `••••••${str.slice(-4)}`;
}

function serializeConfig(doc) {
  if (!doc) return null;
  let maskedAccessToken = "";
  let hasAccessToken = false;
  if (doc.encryptedAccessToken) {
    hasAccessToken = true;
    try {
      maskedAccessToken = maskToken(decrypt(doc.encryptedAccessToken));
    } catch {
      maskedAccessToken = "••••••";
    }
  }

  const templatesObj =
    doc.templates instanceof Map
      ? Object.fromEntries(doc.templates.entries())
      : doc.templates || {};

  return {
    _id: doc._id,
    supervisorId: doc.supervisorId,
    supervisorModel: doc.supervisorModel,
    phoneNumberId: doc.phoneNumberId || "",
    hasAccessToken,
    maskedAccessToken,
    wabaId: doc.wabaId || "",
    verifyToken: doc.verifyToken || "",
    isActive: Boolean(doc.isActive),
    useTemplates: Boolean(doc.useTemplates),
    templateLanguage: doc.templateLanguage || "en",
    templates: templatesObj,
    updatedAt: doc.updatedAt,
    createdAt: doc.createdAt,
  };
}

function resolveTargetAccount(req, bodyOrQuery = {}) {
  if (req.user.role === "superadmin") {
    const supervisorId = bodyOrQuery.supervisorId || null;
    const supervisorModel = ROLE_TYPE_TO_MODEL[bodyOrQuery.supervisorModel] || null;
    return { supervisorId, supervisorModel };
  }
  if (req.user.role === "user") {
    return {
      supervisorId: req.user.id,
      supervisorModel: ROLE_TYPE_TO_MODEL[req.user.roleType] || null,
    };
  }
  if (req.user.role === "worker" || req.user.role === "driver") {
    return {
      supervisorId: req.user.supervisor || null,
      supervisorModel: null,
    };
  }
  return { supervisorId: null, supervisorModel: null };
}

/**
 * Meta Webhook verification endpoint (GET /api/whatsapp/webhook)
 */
exports.verifyWebhook = async (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode !== "subscribe" || !token) {
    return res.sendStatus(403);
  }

  const { verifyToken } = getConfig();
  if (verifyToken && token === verifyToken) {
    return res.status(200).send(challenge);
  }

  const matchingAccount = await WhatsAppConfig.findOne({
    verifyToken: token,
    isActive: true,
  }).select("_id");

  if (matchingAccount) {
    return res.status(200).send(challenge);
  }

  return res.sendStatus(403);
};

/**
 * Meta Webhook event receiver (POST /api/whatsapp/webhook)
 */
exports.handleWebhook = async (req, res) => {
  try {
    const body = req.body;
    if (body?.object === "whatsapp_business_account") {
      const entries = Array.isArray(body.entry) ? body.entry : [];
      for (const entry of entries) {
        const changes = Array.isArray(entry.changes) ? entry.changes : [];
        for (const change of changes) {
          const value = change.value || {};
          if (Array.isArray(value.statuses)) {
            for (const statusObj of value.statuses) {
              console.log(
                `[WhatsApp Webhook] Status=${statusObj.status} id=${statusObj.id} recipient=${statusObj.recipient_id}`
              );
              if (statusObj.errors) {
                console.error("[WhatsApp Webhook] Status error:", statusObj.errors);
              }
            }
          }
          if (Array.isArray(value.messages)) {
            for (const msg of value.messages) {
              console.log(
                `[WhatsApp Webhook] Incoming message from=${msg.from} type=${msg.type} id=${msg.id}`
              );
            }
          }
        }
      }
      return res.sendStatus(200);
    }
    return res.sendStatus(404);
  } catch (error) {
    console.error("[WhatsApp Webhook] Error:", error.message);
    return res.sendStatus(500);
  }
};

/**
 * GET /api/whatsapp/config
 * Superadmin: pass ?supervisorId=...&supervisorModel=... (or omit for all configs).
 * User (School/Branch/BranchGroup): returns their own config.
 */
exports.getWhatsAppConfig = async (req, res) => {
  try {
    if (!["superadmin", "user"].includes(req.user.role)) {
      return res.status(403).json({ message: "Access denied" });
    }

    if (req.user.role === "superadmin" && !req.query.supervisorId) {
      const list = await WhatsAppConfig.find({}).sort({ updatedAt: -1 });
      return res.status(200).json({
        configs: list.map(serializeConfig),
      });
    }

    const { supervisorId, supervisorModel } = resolveTargetAccount(req, req.query);
    if (!supervisorId || !supervisorModel) {
      return res.status(400).json({
        message: "supervisorId and valid supervisorModel (School, Branch, BranchGroup) are required",
      });
    }

    const doc = await WhatsAppConfig.findOne({ supervisorId, supervisorModel });
    return res.status(200).json({
      config: serializeConfig(doc),
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch WhatsApp configuration",
      error: error.message,
    });
  }
};

/**
 * PUT /api/whatsapp/config
 * Superadmin can configure any School/Branch/BranchGroup; User can configure only their own.
 */
exports.upsertWhatsAppConfig = async (req, res) => {
  try {
    if (!["superadmin", "user"].includes(req.user.role)) {
      return res.status(403).json({ message: "Access denied" });
    }

    const { supervisorId, supervisorModel } = resolveTargetAccount(req, req.body);
    if (!supervisorId || !supervisorModel) {
      return res.status(400).json({
        message: "supervisorId and valid supervisorModel (School, Branch, BranchGroup) are required",
      });
    }

    const {
      phoneNumberId,
      accessToken,
      wabaId,
      verifyToken,
      isActive,
      useTemplates,
      templateLanguage,
      templates,
    } = req.body;

    if (!phoneNumberId || !String(phoneNumberId).trim()) {
      return res.status(400).json({ message: "phoneNumberId is required" });
    }

    const existing = await WhatsAppConfig.findOne({ supervisorId, supervisorModel });
    const trimmedToken = typeof accessToken === "string" ? accessToken.trim() : "";
    const isMaskedPlaceholder = trimmedToken.startsWith("••••");

    let encryptedAccessToken = existing?.encryptedAccessToken || "";
    if (trimmedToken && !isMaskedPlaceholder) {
      encryptedAccessToken = encrypt(trimmedToken);
    }

    if (!encryptedAccessToken) {
      return res.status(400).json({ message: "accessToken is required" });
    }

    const updateFields = {
      phoneNumberId: String(phoneNumberId).trim(),
      encryptedAccessToken,
      wabaId: wabaId !== undefined ? String(wabaId).trim() : existing?.wabaId || "",
      verifyToken:
        verifyToken !== undefined ? String(verifyToken).trim() : existing?.verifyToken || "",
      isActive: isActive !== undefined ? Boolean(isActive) : existing?.isActive ?? true,
      useTemplates:
        useTemplates !== undefined ? Boolean(useTemplates) : existing?.useTemplates ?? false,
      templateLanguage:
        templateLanguage !== undefined
          ? String(templateLanguage).trim() || "en"
          : existing?.templateLanguage || "en",
      updatedBy: req.user.id,
      updatedByRole: req.user.role,
    };

    if (templates && typeof templates === "object") {
      const cleanedTemplates = {};
      for (const [k, v] of Object.entries(templates)) {
        if (CONSIGNMENT_STAGES[k] && typeof v === "string" && v.trim()) {
          cleanedTemplates[k] = v.trim();
        }
      }
      updateFields.templates = cleanedTemplates;
    }

    const saved = await WhatsAppConfig.findOneAndUpdate(
      { supervisorId, supervisorModel },
      { $set: updateFields },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    return res.status(200).json({
      message: "WhatsApp configuration saved successfully",
      config: serializeConfig(saved),
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to save WhatsApp configuration",
      error: error.message,
    });
  }
};

/**
 * Send a test message (POST /api/whatsapp/test)
 */
exports.sendTestMessage = async (req, res) => {
  try {
    const { to, message, templateName, languageCode, supervisorId, supervisorModel } =
      req.body;
    if (!to) {
      return res.status(400).json({ message: "Recipient phone number (to) is required" });
    }

    const target = resolveTargetAccount(req, { supervisorId, supervisorModel });
    const config = await resolveWhatsAppConfig(target);

    if (!config || config.disabled) {
      return res.status(400).json({
        message: config?.disabled
          ? "WhatsApp is disabled for this account"
          : "WhatsApp credentials are not configured for this account",
      });
    }

    let data;
    if (templateName) {
      data = await sendTemplateMessage({
        to,
        templateName,
        languageCode: languageCode || "en_US",
        config,
      });
    } else {
      data = await sendTextMessage({
        to,
        body:
          message ||
          "Test message from Maintenance FMS WhatsApp Cloud API integration.",
        config,
      });
    }

    return res.status(200).json({
      message: "WhatsApp test message sent successfully",
      data,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to send WhatsApp test message",
      error: error.response?.data || error.message,
    });
  }
};

/**
 * Trigger any consignment lifecycle stage notification for a Builty
 * POST /api/whatsapp/consignment/:builtyId/notify
 */
exports.notifyConsignmentStage = async (req, res) => {
  try {
    const { builtyId } = req.params;
    const {
      stage,
      recipients,
      expectedLoadingDate,
      estimatedDeliveryDate,
      currentLocation,
      trackingLink,
      delayRemark,
      arrivalTime,
      receivedQuantity,
      remarks,
      receiverName,
      podUrl,
      lrNumber,
      pdfUrl,
    } = req.body;

    if (!stage || !CONSIGNMENT_STAGES[stage]) {
      return res.status(400).json({
        message: "Valid stage is required",
        allowedStages: Object.values(CONSIGNMENT_STAGES),
      });
    }

    const builty = await Builty.findById(builtyId);
    if (!builty) {
      return res.status(404).json({ message: "Builty / Consignment not found" });
    }

    let driver = null;
    if (builty.driverId) {
      driver = await Driver.findById(builty.driverId).select("name contactNumber");
    }

    const result = await sendConsignmentLifecycleNotification({
      stage,
      builty,
      driver,
      recipients: Array.isArray(recipients) ? recipients : null,
      pdfBuffer: req.file ? req.file.buffer : null,
      pdfUrl: pdfUrl || null,
      pdfFileName: req.file ? req.file.originalname : `${builty.tpNo || "bilty-lr"}.pdf`,
      extra: {
        expectedLoadingDate,
        estimatedDeliveryDate,
        currentLocation,
        trackingLink,
        delayRemark,
        arrivalTime,
        receivedQuantity,
        remarks,
        receiverName,
        podUrl,
        lrNumber,
      },
      throwOnError: true,
    });

    return res.status(200).json({
      message: `WhatsApp notification processed for stage ${stage}`,
      ...result,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to send consignment WhatsApp notification",
      error: error.response?.data || error.message,
    });
  }
};

exports.getSupportedStages = (req, res) => {
  return res.status(200).json({
    stages: Object.values(CONSIGNMENT_STAGES),
  });
};
