const axios = require("axios");
const FormData = require("form-data");
const WhatsAppConfig = require("../model/whatsappConfigModel");
const { decrypt } = require("../utils/crypto");

const WHATSAPP_API_VERSION = process.env.WHATSAPP_API_VERSION || "v22.0";

const CONSIGNMENT_STAGES = {
  BOOKING_CREATED: "BOOKING_CREATED",
  VEHICLE_DRIVER_ASSIGNED: "VEHICLE_DRIVER_ASSIGNED",
  LOADING_COMPLETED: "LOADING_COMPLETED",
  DISPATCHED: "DISPATCHED",
  BILTY_LR_GENERATED: "BILTY_LR_GENERATED",
  IN_TRANSIT: "IN_TRANSIT",
  REACHED_DESTINATION: "REACHED_DESTINATION",
  UNLOADING_COMPLETED: "UNLOADING_COMPLETED",
  DELIVERED: "DELIVERED",
};

function getConfig() {
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
  const accessToken = (
    process.env.WHATSAPP_ACCESS_TOKEN ||
    process.env.whatApp_access_token ||
    ""
  ).trim();
  const verifyToken = (process.env.WHATSAPP_VERIFY_TOKEN || "").trim();
  const useTemplates = String(process.env.WHATSAPP_USE_TEMPLATES || "false").toLowerCase() === "true";

  return {
    phoneNumberId,
    accessToken,
    verifyToken,
    useTemplates,
    templateLanguage: process.env.WHATSAPP_TEMPLATE_LANG || "en",
    templates: {},
    source: "env",
    baseUrl: `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`,
  };
}

/**
 * Resolve WhatsApp configuration for a supervisor account (School / Branch / BranchGroup),
 * falling back to .env only if no DB config exists.
 */
async function resolveWhatsAppConfig({ supervisorId, supervisorModel } = {}) {
  if (supervisorId) {
    const query = { supervisorId };
    if (supervisorModel) query.supervisorModel = supervisorModel;

    const dbConfig = await WhatsAppConfig.findOne(query);
    if (dbConfig) {
      if (!dbConfig.isActive) {
        return { disabled: true, source: "db" };
      }

      let decryptedToken = "";
      try {
        decryptedToken = dbConfig.encryptedAccessToken
          ? decrypt(dbConfig.encryptedAccessToken)
          : "";
      } catch (err) {
        console.error("[WhatsApp] Failed to decrypt access token:", err.message);
        return null;
      }

      const phoneNumberId = (dbConfig.phoneNumberId || "").trim();
      const accessToken = (decryptedToken || "").trim();
      if (!phoneNumberId || !accessToken) {
        return null;
      }

      const templatesObj =
        dbConfig.templates instanceof Map
          ? Object.fromEntries(dbConfig.templates.entries())
          : dbConfig.templates || {};

      return {
        phoneNumberId,
        accessToken,
        wabaId: dbConfig.wabaId || "",
        verifyToken: dbConfig.verifyToken || "",
        useTemplates: Boolean(dbConfig.useTemplates),
        templateLanguage: dbConfig.templateLanguage || "en",
        templates: templatesObj,
        source: "db",
        baseUrl: `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`,
      };
    }
  }

  const envConfig = getConfig();
  if (envConfig.phoneNumberId && envConfig.accessToken) {
    return envConfig;
  }
  return null;
}

/**
 * Normalize phone numbers to WhatsApp Cloud API E.164 digits (without '+').
 * Defaults 10-digit numbers to India (+91).
 */
function normalizePhoneNumber(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10) return `91${digits}`;
  if (digits.length === 11 && digits.startsWith("0")) return `91${digits.slice(1)}`;
  return digits;
}

function formatDateTime(value) {
  if (!value) return "N/A";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatProductsSummary(builty) {
  if (Array.isArray(builty?.products) && builty.products.length > 0) {
    return builty.products
      .map((p) => {
        const qty = p.quantity ?? "";
        const unit = p.unit ? ` ${p.unit}` : "";
        const bags = p.totalBags ? ` (${p.totalBags} bags)` : "";
        return `${p.productName || "Item"}: ${qty}${unit}${bags}`.trim();
      })
      .join(", ");
  }
  return "N/A";
}

async function postToWhatsApp(payload, configOverride = null) {
  const activeConfig = configOverride || getConfig();
  const { phoneNumberId, accessToken } = activeConfig || {};
  const baseUrl =
    activeConfig?.baseUrl ||
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`;
  if (!phoneNumberId || !accessToken) {
    throw new Error(
      "WhatsApp credentials missing: configure WhatsApp Settings for this account or in .env"
    );
  }

  const response = await axios.post(`${baseUrl}/messages`, payload, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
    },
    timeout: 15000,
  });

  const msg = response.data?.messages?.[0];
  console.log(
    `[WhatsApp] Sent type=${payload.type} to=${payload.to} id=${msg?.id || "N/A"} status=${msg?.message_status || "accepted"}`
  );

  return response.data;
}

async function sendTextMessage({ to, body, previewUrl = false, config = null }) {
  const normalized = normalizePhoneNumber(to);
  if (!normalized) throw new Error("Valid recipient phone number is required");

  return postToWhatsApp(
    {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: normalized,
      type: "text",
      text: {
        preview_url: previewUrl,
        body,
      },
    },
    config
  );
}

async function sendTemplateMessage({
  to,
  templateName,
  languageCode = "en",
  components = [],
  config = null,
}) {
  const normalized = normalizePhoneNumber(to);
  if (!normalized) throw new Error("Valid recipient phone number is required");

  const payload = {
    messaging_product: "whatsapp",
    to: normalized,
    type: "template",
    template: {
      name: templateName,
      language: { code: languageCode },
    },
  };

  if (Array.isArray(components) && components.length > 0) {
    payload.template.components = components;
  }

  return postToWhatsApp(payload, config);
}

async function uploadMedia({
  buffer,
  fileName,
  mimeType = "application/pdf",
  config = null,
}) {
  const activeConfig = config || getConfig();
  const { phoneNumberId, accessToken } = activeConfig || {};
  const baseUrl =
    activeConfig?.baseUrl ||
    `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`;
  if (!phoneNumberId || !accessToken) {
    throw new Error("WhatsApp credentials missing");
  }

  const form = new FormData();
  form.append("messaging_product", "whatsapp");
  form.append("file", buffer, {
    filename: String(fileName || "document.pdf").trim(),
    contentType: mimeType,
    knownLength: buffer.length,
  });

  const response = await axios.post(`${baseUrl}/media`, form, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...form.getHeaders(),
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 30000,
  });

  return response.data.id;
}

async function sendDocumentByMediaId({
  to,
  mediaId,
  fileName,
  caption,
  config = null,
}) {
  const normalized = normalizePhoneNumber(to);
  if (!normalized) throw new Error("Valid recipient phone number is required");

  return postToWhatsApp(
    {
      messaging_product: "whatsapp",
      to: normalized,
      type: "document",
      document: {
        id: mediaId,
        filename: fileName || "document.pdf",
        ...(caption ? { caption } : {}),
      },
    },
    config
  );
}

async function sendDocumentByUrl({
  to,
  link,
  fileName,
  caption,
  config = null,
}) {
  const normalized = normalizePhoneNumber(to);
  if (!normalized) throw new Error("Valid recipient phone number is required");

  return postToWhatsApp(
    {
      messaging_product: "whatsapp",
      to: normalized,
      type: "document",
      document: {
        link,
        filename: fileName || "document.pdf",
        ...(caption ? { caption } : {}),
      },
    },
    config
  );
}

function buildStageMessage(stage, { builty = {}, driver = null, extra = {} }) {
  const tpNo = builty.tpNo || extra.lrNumber || "N/A";
  const vehicleNumber = builty.vehicleNumber || extra.vehicleNumber || "N/A";
  const driverName = driver?.name || extra.driverName || "N/A";
  const driverPhone = driver?.contactNumber || extra.driverPhone || "N/A";
  const pickup = builty.pickupLocation || extra.pickupLocation || "N/A";
  const destination = builty.destinationLocation || extra.destinationLocation || "N/A";
  const productsSummary = formatProductsSummary(builty);
  const packages = builty.numberOfBags ?? extra.packages ?? "N/A";
  const loadedQty =
    builty.loadingMaterialWeight ?? builty.netWeight ?? extra.loadedQuantity ?? "N/A";

  switch (stage) {
    case CONSIGNMENT_STAGES.BOOKING_CREATED:
      return [
        `*Consignment Booking Confirmed*`,
        `Consignment / TP No: *${tpNo}*`,
        `Consignor: ${builty.consignerName || "N/A"}`,
        `Consignee: ${builty.consigneeName || "N/A"}`,
        `Route: ${pickup} -> ${destination}`,
        `Goods: ${productsSummary}`,
        `Booked On: ${formatDateTime(builty.date || builty.createdAt || new Date())}`,
      ].join("\n");

    case CONSIGNMENT_STAGES.VEHICLE_DRIVER_ASSIGNED:
      return [
        `*Vehicle & Driver Assigned*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: *${vehicleNumber}*`,
        `Driver: ${driverName} (${driverPhone})`,
        `Expected Loading Date: ${formatDateTime(extra.expectedLoadingDate || builty.date)}`,
      ].join("\n");

    case CONSIGNMENT_STAGES.LOADING_COMPLETED:
      return [
        `*Loading Completed*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        `Loaded Quantity: ${loadedQty}`,
        `Packages / Bags: ${packages}`,
        `Goods: ${productsSummary}`,
      ].join("\n");

    case CONSIGNMENT_STAGES.DISPATCHED:
      return [
        `*Consignment Dispatched (Vehicle Out)*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: *${vehicleNumber}*`,
        `Driver: ${driverName} (${driverPhone})`,
        `Route: ${pickup} -> ${destination}`,
        `Dispatch Time: ${formatDateTime(builty.dispatchDate || new Date())}`,
        extra.estimatedDeliveryDate
          ? `Est. Delivery: ${formatDateTime(extra.estimatedDeliveryDate)}`
          : null,
      ]
        .filter(Boolean)
        .join("\n");

    case CONSIGNMENT_STAGES.BILTY_LR_GENERATED:
      return [
        `*Bilty / LR Generated*`,
        `LR / TP No: *${extra.lrNumber || tpNo}*`,
        `Consignor: ${builty.consignerName || "N/A"}`,
        `Consignee: ${builty.consigneeName || "N/A"}`,
        `Vehicle No: ${vehicleNumber}`,
        builty.fareAmount ? `Freight Amount: Rs. ${builty.fareAmount}` : null,
        `Route: ${pickup} -> ${destination}`,
      ]
        .filter(Boolean)
        .join("\n");

    case CONSIGNMENT_STAGES.IN_TRANSIT:
      return [
        `*Consignment In Transit*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        extra.currentLocation ? `Current Location: ${extra.currentLocation}` : null,
        extra.trackingLink ? `Tracking Link: ${extra.trackingLink}` : null,
        extra.delayRemark ? `Update / Delay Remark: ${extra.delayRemark}` : null,
      ]
        .filter(Boolean)
        .join("\n");

    case CONSIGNMENT_STAGES.REACHED_DESTINATION:
      return [
        `*Vehicle Reached Destination*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        `Destination: ${destination}`,
        `Arrival Time: ${formatDateTime(extra.arrivalTime || new Date())}`,
      ].join("\n");

    case CONSIGNMENT_STAGES.UNLOADING_COMPLETED: {
      const receivedQty =
        builty.deliveryMaterialWeight ?? extra.receivedQuantity ?? "N/A";
      const remarks =
        extra.remarks ||
        (builty.isLessDelivered
          ? `Shortage / Less Delivered (Diff: ${builty.weightDifference ?? 0})`
          : "No shortage or damage reported");
      return [
        `*Unloading Completed*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        `Received Quantity: ${receivedQty}`,
        `Remarks: ${remarks}`,
      ].join("\n");
    }

    case CONSIGNMENT_STAGES.DELIVERED:
      return [
        `*Consignment Delivered*`,
        `Consignment / TP No: *${tpNo}*`,
        `Delivery Status: ${builty.deliveryStatus || "Delivered"}`,
        `Delivered On: ${formatDateTime(builty.completedAt || new Date())}`,
        extra.receiverName || builty.consigneeName
          ? `Receiver: ${extra.receiverName || builty.consigneeName}`
          : null,
        extra.podUrl ? `POD: ${extra.podUrl}` : null,
      ]
        .filter(Boolean)
        .join("\n");

    default:
      return `Consignment update for TP No: *${tpNo}* (Stage: ${stage})`;
  }
}

/**
 * Resolve recipient mobile numbers for a consignment lifecycle stage.
 * By default notifies consignor & consignee; stage REACHED_DESTINATION notifies consignee.
 */
function resolveStageRecipients(stage, builty = {}, explicitRecipients = null) {
  if (Array.isArray(explicitRecipients) && explicitRecipients.length > 0) {
    return [...new Set(explicitRecipients.map(normalizePhoneNumber).filter(Boolean))];
  }

  const numbers = [];
  if (stage === CONSIGNMENT_STAGES.REACHED_DESTINATION) {
    if (builty.consigneeContactNumber) numbers.push(builty.consigneeContactNumber);
  } else {
    if (builty.consignerContactNumber) numbers.push(builty.consignerContactNumber);
    if (builty.consigneeContactNumber) numbers.push(builty.consigneeContactNumber);
  }

  return [...new Set(numbers.map(normalizePhoneNumber).filter(Boolean))];
}

/**
 * Send a consignment lifecycle notification to relevant recipients.
 * Designed to be non-throwing when called from background hooks unless throwOnError is true.
 */
async function sendConsignmentLifecycleNotification({
  stage,
  builty,
  driver = null,
  recipients = null,
  extra = {},
  pdfBuffer = null,
  pdfUrl = null,
  pdfFileName = null,
  config: configOverride = null,
  throwOnError = false,
}) {
  try {
    const config =
      configOverride ||
      (await resolveWhatsAppConfig({
        supervisorId: builty?.supervisorId,
        supervisorModel: builty?.supervisorModel,
      }));

    if (!config || config.disabled) {
      return {
        skipped: true,
        reason: config?.disabled
          ? "WhatsApp notifications are disabled for this account"
          : "WhatsApp credentials not configured for this account",
      };
    }

    const targetNumbers = resolveStageRecipients(stage, builty, recipients);
    if (targetNumbers.length === 0) {
      return { skipped: true, reason: "No valid recipient mobile numbers" };
    }

    const messageText = buildStageMessage(stage, { builty, driver, extra });
    const templateEnvKey = `WHATSAPP_TEMPLATE_${stage}`;
    const templateName = (
      config.templates?.[stage] ||
      process.env[templateEnvKey] ||
      ""
    ).trim();

    let uploadedMediaId = null;
    const resolvedFileName = pdfFileName || `${builty?.tpNo || "bilty-lr"}.pdf`;
    if (pdfBuffer) {
      uploadedMediaId = await uploadMedia({
        buffer: pdfBuffer,
        fileName: resolvedFileName,
        mimeType: "application/pdf",
        config,
      });
    }

    const results = [];
    for (const to of targetNumbers) {
      try {
        let resData;
        if (uploadedMediaId) {
          resData = await sendDocumentByMediaId({
            to,
            mediaId: uploadedMediaId,
            fileName: resolvedFileName,
            caption: messageText,
            config,
          });
        } else if (pdfUrl) {
          resData = await sendDocumentByUrl({
            to,
            link: pdfUrl,
            fileName: resolvedFileName,
            caption: messageText,
            config,
          });
        } else if (config.useTemplates && templateName) {
          resData = await sendTemplateMessage({
            to,
            templateName,
            languageCode:
              config.templateLanguage || process.env.WHATSAPP_TEMPLATE_LANG || "en",
            config,
          });
        } else {
          resData = await sendTextMessage({ to, body: messageText, config });
        }

        const msg = resData?.messages?.[0];
        console.log(
          `[WhatsApp] Success stage=${stage} to=${to} id=${msg?.id || "N/A"} status=${msg?.message_status || "accepted"}`
        );
        results.push({ to, success: true, response: resData });
      } catch (err) {
        const apiErr = err.response?.data || err.message;
        console.error(`[WhatsApp] Failed stage=${stage} to=${to}:`, apiErr);
        results.push({ to, success: false, error: apiErr });
      }
    }

    return { stage, results };
  } catch (error) {
    console.error(`[WhatsApp] Error in sendConsignmentLifecycleNotification (${stage}):`, error.message);
    if (throwOnError) throw error;
    return { stage, error: error.message, results: [] };
  }
}

module.exports = {
  CONSIGNMENT_STAGES,
  getConfig,
  resolveWhatsAppConfig,
  normalizePhoneNumber,
  sendTextMessage,
  sendTemplateMessage,
  uploadMedia,
  sendDocumentByMediaId,
  sendDocumentByUrl,
  buildStageMessage,
  resolveStageRecipients,
  sendConsignmentLifecycleNotification,
};
