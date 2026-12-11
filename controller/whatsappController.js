const Builty = require("../model/builtyModel");
const Driver = require("../model/driverModel");
const WhatsAppConfig = require("../model/whatsappConfigModel");
const WhatsAppMessageLog = require("../model/whatsappMessageLogModel");
const { encrypt, decrypt } = require("../utils/crypto");
const {
  CONSIGNMENT_STAGES,
  getConfig,
  resolveWhatsAppConfig,
  hasWhatsAppAccess,
  normalizePhoneNumber,
  sendTextMessage,
  sendTemplateMessage,
  sendConsignmentLifecycleNotification,
} = require("../services/whatsappService");
const { savePublicUpload } = require("../utils/publicUpload");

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

const STATUS_RANK = {
  accepted: 1,
  sent: 2,
  delivered: 3,
  read: 4,
  played: 5,
  failed: 6,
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
              const wamid = statusObj.id;
              const incomingStatus = String(statusObj.status || "").toLowerCase();
              const eventTime = statusObj.timestamp
                ? new Date(Number(statusObj.timestamp) * 1000)
                : new Date();
              const firstErr = Array.isArray(statusObj.errors)
                ? statusObj.errors[0]
                : null;
              const errorCode = firstErr?.code ? String(firstErr.code) : "";
              const errorMessage =
                firstErr?.title ||
                firstErr?.message ||
                firstErr?.error_data?.details ||
                "";

              console.log(
                `[WhatsApp Webhook] Status=${incomingStatus} id=${wamid} recipient=${statusObj.recipient_id}`
              );
              if (statusObj.errors) {
                console.error("[WhatsApp Webhook] Status error:", statusObj.errors);
              }

              if (wamid && STATUS_RANK[incomingStatus]) {
                try {
                  const existing = await WhatsAppMessageLog.findOne({ wamid });
                  if (existing) {
                    const currentRank = STATUS_RANK[existing.status] || 0;
                    const nextRank = STATUS_RANK[incomingStatus] || 0;
                    const updateSet = { lastWebhookAt: new Date() };

                    if (incomingStatus === "sent" && !existing.sentAt) {
                      updateSet.sentAt = eventTime;
                    } else if (incomingStatus === "delivered" && !existing.deliveredAt) {
                      updateSet.deliveredAt = eventTime;
                    } else if (incomingStatus === "read" && !existing.readAt) {
                      updateSet.readAt = eventTime;
                    } else if (incomingStatus === "failed") {
                      updateSet.failedAt = eventTime;
                      if (errorCode) updateSet.errorCode = errorCode;
                      if (errorMessage) updateSet.errorMessage = errorMessage;
                      if (statusObj.errors) updateSet.errorDetails = statusObj.errors;
                    }

                    if (incomingStatus === "failed" || nextRank >= currentRank) {
                      updateSet.status = incomingStatus;
                    }

                    await WhatsAppMessageLog.updateOne(
                      { _id: existing._id },
                      {
                        $set: updateSet,
                        $push: {
                          statusHistory: {
                            status: incomingStatus,
                            timestamp: eventTime,
                            errorCode,
                            errorMessage,
                          },
                        },
                      }
                    );
                  }
                } catch (dbErr) {
                  console.error(
                    "[WhatsApp Webhook] Failed to update status log:",
                    dbErr.message
                  );
                }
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
 * GET /api/whatsapp/access
 * Returns whether the current authenticated user's account has WhatsApp access granted by superadmin.
 */
exports.getWhatsAppAccess = async (req, res) => {
  try {
    if (req.user.role === "superadmin") {
      const activeConfigs = await WhatsAppConfig.find({ isActive: true })
        .select("supervisorId")
        .lean();
      return res.status(200).json({
        hasAccess: true,
        isSuperadmin: true,
        enabledSupervisorIds: activeConfigs.map((c) => String(c.supervisorId)),
      });
    }
    const target = resolveTargetAccount(req, req.query);
    const hasAccess = await hasWhatsAppAccess(target);
    return res.status(200).json({ hasAccess, isSuperadmin: false, enabledSupervisorIds: [] });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to check WhatsApp access",
      error: error.message,
    });
  }
};

/**
 * GET /api/whatsapp/config
 * Superadmin: pass ?supervisorId=...&supervisorModel=... (or omit for all configs).
 * User (School/Branch/BranchGroup): returns their own config ONLY if superadmin granted WhatsApp access.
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
    if (req.user.role !== "superadmin" && (!doc || !doc.isActive)) {
      return res.status(403).json({
        message: "WhatsApp access has not been granted by superadmin for this account",
      });
    }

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
 * Superadmin can grant/revoke access and configure any School/Branch/BranchGroup.
 * User (School/Branch/BranchGroup) can configure their own credentials/templates ONLY if superadmin granted access.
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

    const existing = await WhatsAppConfig.findOne({ supervisorId, supervisorModel });
    if (req.user.role !== "superadmin" && (!existing || !existing.isActive)) {
      return res.status(403).json({
        message: "WhatsApp access has not been granted by superadmin for this account",
      });
    }

    const envConfig = getConfig();
    const hasEnvCredentials = Boolean(envConfig.phoneNumberId && envConfig.accessToken);
    const nextIsActive =
      req.user.role === "superadmin"
        ? isActive !== undefined
          ? Boolean(isActive)
          : existing?.isActive ?? true
        : existing.isActive;

    const trimmedPhoneNumberId =
      phoneNumberId !== undefined ? String(phoneNumberId).trim() : existing?.phoneNumberId || "";
    const trimmedToken = typeof accessToken === "string" ? accessToken.trim() : "";
    const isMaskedPlaceholder = trimmedToken.startsWith("••••");

    let encryptedAccessToken = existing?.encryptedAccessToken || "";
    if (trimmedToken && !isMaskedPlaceholder) {
      encryptedAccessToken = encrypt(trimmedToken);
    }

    if (nextIsActive && !hasEnvCredentials) {
      if (!trimmedPhoneNumberId) {
        return res.status(400).json({ message: "phoneNumberId is required" });
      }
      if (!encryptedAccessToken) {
        return res.status(400).json({ message: "accessToken is required" });
      }
    }

    const updateFields = {
      phoneNumberId: trimmedPhoneNumberId,
      encryptedAccessToken,
      wabaId: wabaId !== undefined ? String(wabaId).trim() : existing?.wabaId || "",
      verifyToken:
        verifyToken !== undefined ? String(verifyToken).trim() : existing?.verifyToken || "",
      isActive: nextIsActive,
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
    if (req.user.role !== "superadmin") {
      const granted = await hasWhatsAppAccess(target);
      if (!granted) {
        return res.status(403).json({
          message: "WhatsApp access has not been granted by superadmin for this account",
        });
      }
    }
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

    const msg = data?.messages?.[0];
    const wamid = msg?.id || undefined;
    const initialStatus = msg?.message_status === "sent" ? "sent" : "accepted";
    try {
      await WhatsAppMessageLog.create({
        ...(wamid ? { wamid } : {}),
        supervisorId: target.supervisorId || null,
        supervisorModel: target.supervisorModel || null,
        stage: "TEST",
        recipient: normalizePhoneNumber(to) || String(to).trim(),
        messageType: templateName ? "template" : "text",
        phoneNumberId: config.phoneNumberId || "",
        status: initialStatus,
        ...(initialStatus === "sent" ? { sentAt: new Date() } : {}),
        statusHistory: [{ status: initialStatus, timestamp: new Date() }],
      });
    } catch (logErr) {
      console.error("[WhatsApp] Failed to persist test log:", logErr.message);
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
      documentType,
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

    if (req.user.role !== "superadmin") {
      const target = resolveTargetAccount(req);
      if (
        !target.supervisorId ||
        String(builty.supervisorId) !== String(target.supervisorId)
      ) {
        return res.status(403).json({ message: "Access denied for this consignment" });
      }
      const granted = await hasWhatsAppAccess({
        supervisorId: builty.supervisorId,
        supervisorModel: builty.supervisorModel,
      });
      if (!granted) {
        return res.status(403).json({
          message: "WhatsApp access has not been granted by superadmin for this account",
        });
      }
    }

    let driver = null;
    if (builty.driverId) {
      driver = await Driver.findById(builty.driverId).select("name contactNumber");
    }

    const isLoadingKataPauti =
      stage === CONSIGNMENT_STAGES.LOADING_COMPLETED && Boolean(req.file);
    const isUnloadingKataPauti =
      stage === CONSIGNMENT_STAGES.UNLOADING_COMPLETED && Boolean(req.file);
    const isStageKataPauti = isLoadingKataPauti || isUnloadingKataPauti;

    const uploadedKataPauti = isLoadingKataPauti
      ? savePublicUpload(req.file, req, "builty/kata-pauti")
      : isUnloadingKataPauti
        ? savePublicUpload(req.file, req, "builty/unloading-kata-pauti")
        : null;

    if (uploadedKataPauti?.url) {
      if (isLoadingKataPauti) {
        builty.loadingKataPautiPath = uploadedKataPauti.relativePath;
        builty.loadingKataPautiUrl = `${uploadedKataPauti.baseUrl}/api/kp/${builty._id}`;
      } else if (isUnloadingKataPauti) {
        builty.unloadingKataPautiPath = uploadedKataPauti.relativePath;
        builty.unloadingKataPautiUrl = `${uploadedKataPauti.baseUrl}/api/ukp/${builty._id}`;
      }
      await builty.save();
    }

    const stageKataPautiUrl = isLoadingKataPauti
      ? builty.loadingKataPautiUrl
      : isUnloadingKataPauti
        ? builty.unloadingKataPautiUrl
        : null;

    const result = await sendConsignmentLifecycleNotification({
      stage,
      builty,
      driver,
      recipients: Array.isArray(recipients) ? recipients : null,
      pdfBuffer: !isStageKataPauti && req.file ? req.file.buffer : null,
      pdfUrl: pdfUrl || null,
      pdfFileName: req.file ? req.file.originalname : `${builty.tpNo || "bilty-lr"}.pdf`,
      pdfMimeType: !isStageKataPauti && req.file ? req.file.mimetype : null,
      extra: {
        expectedLoadingDate,
        estimatedDeliveryDate,
        currentLocation,
        trackingLink,
        frontendBaseUrl:
          req.headers?.origin ||
          (() => {
            try {
              return req.headers?.referer ? new URL(req.headers.referer).origin : undefined;
            } catch {
              return undefined;
            }
          })(),
        delayRemark,
        arrivalTime,
        receivedQuantity,
        remarks,
        receiverName,
        podUrl,
        lrNumber,
        documentType,
        ...(stageKataPautiUrl ? { kataPautiUrl: stageKataPautiUrl } : {}),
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

exports.getSupportedStages = async (req, res) => {
  if (req.user.role !== "superadmin") {
    const target = resolveTargetAccount(req);
    const granted = await hasWhatsAppAccess(target);
    if (!granted) {
      return res.status(403).json({
        message: "WhatsApp access has not been granted by superadmin for this account",
      });
    }
  }
  return res.status(200).json({
    stages: Object.values(CONSIGNMENT_STAGES),
  });
};

/**
 * GET /api/whatsapp/logs
 * Paginated WhatsApp delivery/read/failure logs scoped to the current account.
 */
exports.getMessageLogs = async (req, res) => {
  try {
    const {
      builtyId,
      status,
      stage,
      search,
      page = 1,
      limit = 20,
    } = req.query;

    const target = resolveTargetAccount(req, req.query);
    if (req.user.role !== "superadmin") {
      const granted = await hasWhatsAppAccess(target);
      if (!granted) {
        return res.status(403).json({
          message: "WhatsApp access has not been granted by superadmin for this account",
        });
      }
    }
    const baseQuery = {};
    if (target.supervisorId) {
      baseQuery.supervisorId = target.supervisorId;
    }

    const query = { ...baseQuery };
    if (builtyId) query.builtyId = builtyId;
    if (status) query.status = status;
    if (stage) query.stage = stage;
    if (search && String(search).trim()) {
      const regex = new RegExp(String(search).trim(), "i");
      query.$or = [
        { tpNo: regex },
        { recipient: regex },
        { recipientName: regex },
        { errorMessage: regex },
      ];
    }

    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (pageNum - 1) * limitNum;

    const [logs, total, aggCounts] = await Promise.all([
      WhatsAppMessageLog.find(query)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limitNum)
        .lean(),
      WhatsAppMessageLog.countDocuments(query),
      WhatsAppMessageLog.aggregate([
        { $match: baseQuery },
        { $group: { _id: "$status", count: { $sum: 1 } } },
      ]),
    ]);

    const summary = {
      total: 0,
      accepted: 0,
      sent: 0,
      delivered: 0,
      read: 0,
      failed: 0,
    };
    for (const row of aggCounts) {
      if (row._id && Object.prototype.hasOwnProperty.call(summary, row._id)) {
        summary[row._id] = row.count;
      }
      summary.total += row.count;
    }

    return res.status(200).json({
      logs,
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.max(1, Math.ceil(total / limitNum)),
      summary,
    });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch WhatsApp message logs",
      error: error.message,
    });
  }
};

/**
 * GET /api/whatsapp/consignment/:builtyId/logs
 * Returns WhatsApp message logs for a single Builty.
 */
exports.getBuiltyMessageLogs = async (req, res) => {
  try {
    const { builtyId } = req.params;
    if (req.user.role !== "superadmin") {
      const target = resolveTargetAccount(req);
      const granted = await hasWhatsAppAccess(target);
      if (!granted) {
        return res.status(403).json({
          message: "WhatsApp access has not been granted by superadmin for this account",
        });
      }
      const builty = await Builty.findById(builtyId).select("supervisorId").lean();
      if (builty && String(builty.supervisorId) !== String(target.supervisorId)) {
        return res.status(403).json({ message: "Access denied for this consignment" });
      }
    }
    const logs = await WhatsAppMessageLog.find({ builtyId })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    return res.status(200).json({ logs });
  } catch (error) {
    return res.status(500).json({
      message: "Failed to fetch consignment WhatsApp logs",
      error: error.message,
    });
  }
};
