const axios = require('axios')
const FormData = require('form-data')
const WhatsAppConfig = require('../model/whatsappConfigModel')
const WhatsAppMessageLog = require('../model/whatsappMessageLogModel')
const { decrypt } = require('../utils/crypto')

const WHATSAPP_API_VERSION = process.env.WHATSAPP_API_VERSION || 'v22.0'

const CONSIGNMENT_STAGES = {
  BOOKING_CREATED: 'BOOKING_CREATED',
  BOOKING_UPDATED: 'BOOKING_UPDATED',
  VEHICLE_DRIVER_ASSIGNED: 'VEHICLE_DRIVER_ASSIGNED',
  LOADING_COMPLETED: 'LOADING_COMPLETED',
  DISPATCHED: 'DISPATCHED',
  BILTY_LR_GENERATED: 'BILTY_LR_GENERATED',
  IN_TRANSIT: 'IN_TRANSIT',
  REACHED_DESTINATION: 'REACHED_DESTINATION',
  UNLOADING_COMPLETED: 'UNLOADING_COMPLETED',
  DELIVERED: 'DELIVERED',
}

function getConfig() {
  const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
  const accessToken = (
    process.env.WHATSAPP_ACCESS_TOKEN ||
    process.env.whatApp_access_token ||
    ''
  ).trim()
  const verifyToken = (process.env.WHATSAPP_VERIFY_TOKEN || '').trim()
  const useTemplates =
    String(process.env.WHATSAPP_USE_TEMPLATES || 'false').toLowerCase() === 'true'

  return {
    phoneNumberId,
    accessToken,
    verifyToken,
    useTemplates,
    templateLanguage: process.env.WHATSAPP_TEMPLATE_LANG || 'en',
    templates: {},
    source: 'env',
    baseUrl: `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`,
  }
}

/**
 * Resolve WhatsApp configuration for a supervisor account (School / Branch / BranchGroup).
 * Access is granted ONLY if a WhatsAppConfig document exists for the supervisor with isActive: true.
 * Falls back to .env credentials only after verifying superadmin-granted access in DB.
 */
async function resolveWhatsAppConfig({ supervisorId, supervisorModel } = {}) {
  if (!supervisorId) {
    return null
  }

  const query = { supervisorId }
  if (supervisorModel) query.supervisorModel = supervisorModel

  const dbConfig = await WhatsAppConfig.findOne(query)
  if (!dbConfig || !dbConfig.isActive) {
    return { disabled: true, noAccess: !dbConfig, source: 'db' }
  }

  let decryptedToken = ''
  try {
    decryptedToken = dbConfig.encryptedAccessToken ? decrypt(dbConfig.encryptedAccessToken) : ''
  } catch (err) {
    console.error('[WhatsApp] Failed to decrypt access token:', err.message)
    return null
  }

  const templatesObj =
    dbConfig.templates instanceof Map
      ? Object.fromEntries(dbConfig.templates.entries())
      : dbConfig.templates || {}

  const dbPhoneNumberId = (dbConfig.phoneNumberId || '').trim()
  const dbAccessToken = (decryptedToken || '').trim()
  if (dbPhoneNumberId && dbAccessToken) {
    return {
      phoneNumberId: dbPhoneNumberId,
      accessToken: dbAccessToken,
      wabaId: dbConfig.wabaId || '',
      verifyToken: dbConfig.verifyToken || '',
      useTemplates: Boolean(dbConfig.useTemplates),
      templateLanguage: dbConfig.templateLanguage || 'en',
      templates: templatesObj,
      source: 'db',
      baseUrl: `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${dbPhoneNumberId}`,
    }
  }

  const envConfig = getConfig()
  if (envConfig.phoneNumberId && envConfig.accessToken) {
    return {
      ...envConfig,
      wabaId: dbConfig.wabaId || '',
      verifyToken: dbConfig.verifyToken || envConfig.verifyToken || '',
      useTemplates: Boolean(dbConfig.useTemplates),
      templateLanguage: dbConfig.templateLanguage || envConfig.templateLanguage || 'en',
      templates: templatesObj,
      source: 'env',
    }
  }

  return null
}

/**
 * Check whether superadmin has granted WhatsApp access to a supervisor account.
 */
async function hasWhatsAppAccess({ supervisorId, supervisorModel } = {}) {
  if (!supervisorId) return false
  const query = { supervisorId, isActive: true }
  if (supervisorModel) query.supervisorModel = supervisorModel
  const doc = await WhatsAppConfig.findOne(query).select('_id').lean()
  return Boolean(doc)
}

/**
 * Normalize phone numbers to WhatsApp Cloud API E.164 digits (without '+').
 * Defaults 10-digit numbers to India (+91).
 */
function normalizePhoneNumber(phone) {
  if (!phone) return null
  const digits = String(phone).replace(/\D/g, '')
  if (!digits) return null
  if (digits.length === 10) return `91${digits}`
  if (digits.length === 11 && digits.startsWith('0')) return `91${digits.slice(1)}`
  return digits
}

function formatLongDateTime(value) {
  if (!value) return 'N/A'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  })
}

function formatCurrencyIN(amount) {
  const num = Number(amount || 0)
  if (!num || num <= 0) return 'N/A'
  return `₹${num.toLocaleString('en-IN')}`
}

function formatDateTime(value) {
  if (!value) return 'N/A'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return String(value)
  return d.toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

function formatKgToQtl(value) {
  if (value === undefined || value === null || value === "" || value === "N/A") {
    return "N/A";
  }
  const num = Number(value);
  if (Number.isNaN(num)) return String(value);
  const qtl = Number((num / 100).toFixed(2));
  return `${qtl.toLocaleString("en-IN")} Qtl`;
}

function formatNumberIN(value) {
  if (value === undefined || value === null || value === '' || value === 'N/A') {
    return 'N/A'
  }
  const num = Number(value)
  if (Number.isNaN(num)) return String(value)
  return num.toLocaleString('en-IN')
}

function formatProductsBullets(builty) {
  if (Array.isArray(builty?.products) && builty.products.length > 0) {
    return builty.products
      .map((p) => {
        const hasQty =
          p.quantity !== '' && p.quantity !== null && p.quantity !== undefined && Number(p.quantity) !== 0
        const unit = p.unit ? ` ${p.unit}` : ''
        const qtyPart = hasQty ? `: ${p.quantity}${unit}` : ''
        const bags = p.totalBags ? ` (${p.totalBags} Bags)` : ''
        return `• ${p.productName || 'Item'}${qtyPart}${bags}`.trim()
      })
      .join('\n')
  }
  return '• N/A'
}

function formatProductsSummary(builty) {
  if (Array.isArray(builty?.products) && builty.products.length > 0) {
    return builty.products
      .map((p) => {
        const hasQty =
          p.quantity !== '' && p.quantity !== null && p.quantity !== undefined && Number(p.quantity) !== 0
        const unit = p.unit ? ` ${p.unit}` : ''
        const qtyPart = hasQty ? `: ${p.quantity}${unit}` : ''
        const bags = p.totalBags ? ` (${p.totalBags} bags)` : ''
        return `${p.productName || 'Item'}${qtyPart}${bags}`.trim()
      })
      .join(', ')
  }
  return 'N/A'
}

async function postToWhatsApp(payload, configOverride = null) {
  const activeConfig = configOverride || getConfig()
  const { phoneNumberId, accessToken } = activeConfig || {}
  const baseUrl =
    activeConfig?.baseUrl || `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`
  if (!phoneNumberId || !accessToken) {
    throw new Error(
      'WhatsApp credentials missing: configure WhatsApp Settings for this account or in .env',
    )
  }

  const response = await axios.post(`${baseUrl}/messages`, payload, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    timeout: 15000,
  })

  const msg = response.data?.messages?.[0]
  console.log(
    `[WhatsApp] Sent type=${payload.type} to=${payload.to} id=${msg?.id || 'N/A'} status=${msg?.message_status || 'accepted'}`,
  )

  return response.data
}

async function sendTextMessage({ to, body, previewUrl = false, config = null }) {
  const normalized = normalizePhoneNumber(to)
  if (!normalized) throw new Error('Valid recipient phone number is required')

  return postToWhatsApp(
    {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalized,
      type: 'text',
      text: {
        preview_url: previewUrl,
        body,
      },
    },
    config,
  )
}

async function sendTemplateMessage({
  to,
  templateName,
  languageCode = 'en',
  components = [],
  config = null,
}) {
  const normalized = normalizePhoneNumber(to)
  if (!normalized) throw new Error('Valid recipient phone number is required')

  const payload = {
    messaging_product: 'whatsapp',
    to: normalized,
    type: 'template',
    template: {
      name: templateName,
      language: { code: languageCode },
    },
  }

  if (Array.isArray(components) && components.length > 0) {
    payload.template.components = components
  }

  return postToWhatsApp(payload, config)
}

async function uploadMedia({ buffer, fileName, mimeType = 'application/pdf', config = null }) {
  const activeConfig = config || getConfig()
  const { phoneNumberId, accessToken } = activeConfig || {}
  const baseUrl =
    activeConfig?.baseUrl || `https://graph.facebook.com/${WHATSAPP_API_VERSION}/${phoneNumberId}`
  if (!phoneNumberId || !accessToken) {
    throw new Error('WhatsApp credentials missing')
  }

  const form = new FormData()
  form.append('messaging_product', 'whatsapp')
  form.append('file', buffer, {
    filename: String(fileName || 'document.pdf').trim(),
    contentType: mimeType,
    knownLength: buffer.length,
  })

  const response = await axios.post(`${baseUrl}/media`, form, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      ...form.getHeaders(),
    },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
    timeout: 30000,
  })

  return response.data.id
}

async function sendImageByMediaId({ to, mediaId, caption, config = null }) {
  const normalized = normalizePhoneNumber(to)
  if (!normalized) throw new Error('Valid recipient phone number is required')

  return postToWhatsApp(
    {
      messaging_product: 'whatsapp',
      to: normalized,
      type: 'image',
      image: {
        id: mediaId,
        ...(caption ? { caption } : {}),
      },
    },
    config,
  )
}

async function sendDocumentByMediaId({ to, mediaId, fileName, caption, config = null }) {
  const normalized = normalizePhoneNumber(to)
  if (!normalized) throw new Error('Valid recipient phone number is required')

  return postToWhatsApp(
    {
      messaging_product: 'whatsapp',
      to: normalized,
      type: 'document',
      document: {
        id: mediaId,
        filename: fileName || 'document.pdf',
        ...(caption ? { caption } : {}),
      },
    },
    config,
  )
}

async function sendDocumentByUrl({ to, link, fileName, caption, config = null }) {
  const normalized = normalizePhoneNumber(to)
  if (!normalized) throw new Error('Valid recipient phone number is required')

  return postToWhatsApp(
    {
      messaging_product: 'whatsapp',
      to: normalized,
      type: 'document',
      document: {
        link,
        filename: fileName || 'document.pdf',
        ...(caption ? { caption } : {}),
      },
    },
    config,
  )
}

function computeBhada(builty = {}) {
  const fare = Number(builty.fareAmount || 0)
  if (fare > 0) return fare

  const rate = Number(builty.transportRateAmount || 0)
  if (rate <= 0) return 0

  const rateType = builty.transportRateType || 'fixed'
  if (rateType === 'fixed') return rate

  const grossKG = Number(builty.loadingLoadedWeight ?? builty.grossWeight ?? 0)
  const tareKG = Number(builty.loadingEmptyWeight ?? builty.tareWeight ?? 0)
  const netWeightKG =
    builty.loadingMaterialWeight !== undefined && builty.loadingMaterialWeight !== null
      ? Number(builty.loadingMaterialWeight)
      : Math.max(0, grossKG - tareKG)

  if (rateType === 'per_quintal') {
    return Number((rate * (netWeightKG / 100)).toFixed(2))
  }
  if (rateType === 'per_ton') {
    return Number((rate * (netWeightKG / 1000)).toFixed(2))
  }
  return rate
}

function buildPublicTrackingLink(builty = {}, extra = {}) {
  if (extra.trackingLink && String(extra.trackingLink).trim()) {
    return String(extra.trackingLink).trim()
  }
  const id = builty?._id || builty?.id
  if (!id) return null
  const rawBase =
    extra.frontendBaseUrl ||
    process.env.FRONTEND_URL ||
    process.env.PUBLIC_FRONTEND_URL ||
    process.env.CLIENT_URL ||
    ''
  const base = String(rawBase).trim().replace(/\/+$/, '')
  if (!base) return null
  return `${base}/#/track/${id}`
}

function buildStageMessage(stage, { builty = {}, driver = null, extra = {} }) {
  const tpNo = builty.tpNo || extra.lrNumber || 'N/A'
  const vehicleNumber = builty.vehicleNumber || extra.vehicleNumber || 'N/A'
  const driverName = driver?.name || extra.driverName || 'N/A'
  const driverPhone = driver?.contactNumber || extra.driverPhone || 'N/A'
  const pickup = builty.pickupLocation || extra.pickupLocation || 'N/A'
  const destination = builty.destinationLocation || extra.destinationLocation || 'N/A'
  const productsSummary = formatProductsSummary(builty)
  const productBagsSum = Array.isArray(builty?.products)
    ? builty.products.reduce((sum, p) => sum + (Number(p?.totalBags) || 0), 0)
    : 0
  const packages =
    Number(builty.numberOfBags) > 0
      ? Number(builty.numberOfBags)
      : productBagsSum > 0
        ? productBagsSum
        : (extra.packages ?? 'N/A')
  const rawLoadedQty = builty.loadingMaterialWeight ?? builty.netWeight ?? extra.loadedQuantity
  const loadedQtyFormatted =
    rawLoadedQty !== undefined && rawLoadedQty !== null && !Number.isNaN(Number(rawLoadedQty))
      ? formatKgToQtl(rawLoadedQty)
      : rawLoadedQty || 'N/A'

  const recipientName = extra.recipientName || 'User'
  const trackingLink = buildPublicTrackingLink(builty, extra)

  switch (stage) {
    case CONSIGNMENT_STAGES.BOOKING_CREATED: {
      const bhada = computeBhada(builty)
      return [
        `🚛 *New Consignment / Builty Created*`,
        ``,
        `Dear ${recipientName},`,
        ``,
        `A new consignment has been successfully created.`,
        ``,
        `📋 *Consignment Details*`,
        `━━━━━━━━━━━━━━━━━━`,
        `*TP / Consignment No:* ${tpNo}`,
        `*Vehicle No:* ${vehicleNumber}`,
        `*Driver Name:* ${driverName}`,
        ``,
        `📍 *Route Details*`,
        `*From:* ${pickup}`,
        `*To:* ${destination}`,
        ``,
        `💰 *Freight Details*`,
        `*Bhada (Freight Rate):* ${formatCurrencyIN(bhada)}`,
        ``,
        `🕒 *Created On:* ${formatLongDateTime(builty.createdAt || new Date())}`,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
        `━━━━━━━━━━━━━━━━━━`,
        ``,
        `Your consignment is now registered in our system.`,
        ``,
        `This is an automated notification from *FMS (Fleet Management System)*.`,
        ``,
        `Thank you for choosing our services.`,
      ]
        .filter((line) => line !== null)
        .join('\n')
    }

    case CONSIGNMENT_STAGES.BOOKING_UPDATED: {
      const bhada = computeBhada(builty)
      const changes = Array.isArray(extra.changes) ? extra.changes : []
      const isFreightOnly = changes.length === 1 && changes[0] === 'Rate / Bhada'
      const introText =
        changes.length > 0 && !isFreightOnly
          ? `The details (${changes.join(', ')}) for your consignment have been successfully updated.`
          : `The freight details for your consignment have been successfully updated.`

      return [
        `🚛 *Consignment / Builty Update Notification*`,
        ``,
        `Dear ${recipientName},`,
        ``,
        introText,
        ``,
        `📋 *Consignment Details*`,
        `━━━━━━━━━━━━━━━━━━`,
        `*TP / Consignment No:* ${tpNo}`,
        `*Vehicle No:* ${vehicleNumber}`,
        `*Driver Name:* ${driverName}`,
        ``,
        `📍 *Route Details*`,
        `*From:* ${pickup}`,
        `*To:* ${destination}`,
        ``,
        `💰 *Updated Freight Details*`,
        `*Bhada (Freight Rate):* ${formatCurrencyIN(bhada)}`,
        ``,
        `🕒 *Updated On:* ${formatLongDateTime(new Date())}`,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
        `━━━━━━━━━━━━━━━━━━`,
        ``,
        `This is an automated notification from *FMS (Fleet Management System)*.`,
        ``,
        `Thank you for choosing our services.`,
      ]
        .filter((line) => line !== null)
        .join('\n')
    }

    case CONSIGNMENT_STAGES.VEHICLE_DRIVER_ASSIGNED:
      return [
        `*Vehicle & Driver Assigned*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: *${vehicleNumber}*`,
        `Driver: ${driverName} (${driverPhone})`,
        `Expected Loading Date: ${formatDateTime(extra.expectedLoadingDate || builty.date)}`,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
      ]
        .filter(Boolean)
        .join('\n')

    case CONSIGNMENT_STAGES.LOADING_COMPLETED: {
      const productsBullets = formatProductsBullets(builty)
      const kataPautiUrl = extra.kataPautiUrl || builty.loadingKataPautiUrl || null
      return [
        `📦 *LOADING COMPLETED*`,
        ``,
        `*Consignment / TP No:* ${tpNo}`,
        `*Vehicle No:* ${vehicleNumber}`,
        ``,
        `📊 *LOADING DETAILS*`,
        ``,
        `*Loaded Quantity:* ${loadedQtyFormatted}`,
        `*Packages / Bags:* ${formatNumberIN(packages)}`,
        ``,
        `*Goods Details:*`,
        productsBullets,
        kataPautiUrl ? `\n📄 *Kata Pauti:* ${kataPautiUrl}` : null,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
        ``,
        `Thank you.`,
      ]
        .filter((line) => line !== null)
        .join('\n')
    }

    case CONSIGNMENT_STAGES.DISPATCHED:
      return [
        `🚛 *CONSIGNMENT DISPATCHED (VEHICLE OUT)*`,
        ``,
        `*Consignment / TP No:* ${tpNo}`,
        `*Vehicle No:* ${vehicleNumber}`,
        `*Driver Name:* ${driverName}`,
        `*Driver Contact:* ${driverPhone}`,
        ``,
        `📍 *From:* ${pickup}`,
        ``,
        `📍 *To:* ${destination}`,
        ``,
        `🕒 *Dispatch Date & Time:* ${formatDateTime(builty.dispatchDate || new Date())}`,
        extra.estimatedDeliveryDate
          ? `📅 *Est. Delivery:* ${formatDateTime(extra.estimatedDeliveryDate)}`
          : null,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
        ``,
        `Thank you.`,
      ]
        .filter((line) => line !== null)
        .join('\n')

    case CONSIGNMENT_STAGES.BILTY_LR_GENERATED:
      return [
        `*${extra.documentType || 'Bilty / LR'}*`,
        `LR / TP No: *${extra.lrNumber || tpNo}*`,
        `Consignor: ${builty.consignerName || 'N/A'}`,
        `Consignee: ${builty.consigneeName || 'N/A'}`,
        `Vehicle No: ${vehicleNumber}`,
        builty.fareAmount ? `Freight Amount: Rs. ${builty.fareAmount}` : null,
        `Route: ${pickup} -> ${destination}`,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
      ]
        .filter(Boolean)
        .join('\n')

    case CONSIGNMENT_STAGES.IN_TRANSIT:
      return [
        `*Consignment In Transit*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        extra.currentLocation ? `Current Location: ${extra.currentLocation}` : null,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
        extra.delayRemark ? `Update / Delay Remark: ${extra.delayRemark}` : null,
      ]
        .filter(Boolean)
        .join('\n')

    case CONSIGNMENT_STAGES.REACHED_DESTINATION:
      return [
        `*Vehicle Reached Destination*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        `Destination: ${destination}`,
        `Arrival Time: ${formatDateTime(extra.arrivalTime || new Date())}`,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
      ]
        .filter(Boolean)
        .join('\n')

    case CONSIGNMENT_STAGES.UNLOADING_COMPLETED: {
      const receivedQty =
        builty.deliveryMaterialWeight !== undefined && builty.deliveryMaterialWeight !== null
          ? formatKgToQtl(builty.deliveryMaterialWeight)
          : extra.receivedQuantity
            ? Number.isNaN(Number(extra.receivedQuantity))
              ? extra.receivedQuantity
              : formatKgToQtl(extra.receivedQuantity)
            : 'N/A'
      const remarks =
        extra.remarks ||
        (builty.isLessDelivered
          ? `Shortage / Less Delivered (Diff: ${formatKgToQtl(builty.weightDifference ?? 0)})`
          : 'No shortage or damage reported')
      const unloadingKataPautiUrl = extra.kataPautiUrl || builty.unloadingKataPautiUrl || null
      return [
        `*Unloading Completed*`,
        `Consignment / TP No: *${tpNo}*`,
        `Vehicle No: ${vehicleNumber}`,
        `Received Quantity: ${receivedQty}`,
        `Remarks: ${remarks}`,
        unloadingKataPautiUrl ? `📄 *Kata Pauti:* ${unloadingKataPautiUrl}` : null,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
      ]
        .filter((line) => line !== null)
        .join('\n')
    }

    case CONSIGNMENT_STAGES.DELIVERED:
      return [
        `*Consignment Delivered*`,
        `Consignment / TP No: *${tpNo}*`,
        `Delivery Status: ${builty.deliveryStatus || 'Delivered'}`,
        `Delivered On: ${formatDateTime(builty.completedAt || new Date())}`,
        extra.receiverName || builty.consigneeName
          ? `Receiver: ${extra.receiverName || builty.consigneeName}`
          : null,
        extra.podUrl ? `POD: ${extra.podUrl}` : null,
        extra.invoiceUrl ? `🧾 *View Invoice / Summary:* ${extra.invoiceUrl}` : null,
        trackingLink ? `🔗 *Track Live:* ${trackingLink}` : null,
      ]
        .filter(Boolean)
        .join('\n')

    default:
      return `Consignment update for TP No: *${tpNo}* (Stage: ${stage})`
  }
}

/**
 * Resolve recipient mobile numbers for a consignment lifecycle stage.
 * By default notifies consignor & consignee; stage REACHED_DESTINATION notifies consignee.
 */
function resolveStageRecipients(stage, builty = {}, explicitRecipients = null) {
  if (Array.isArray(explicitRecipients) && explicitRecipients.length > 0) {
    return [...new Set(explicitRecipients.map(normalizePhoneNumber).filter(Boolean))]
  }

  const numbers = []
  if (stage === CONSIGNMENT_STAGES.REACHED_DESTINATION) {
    if (builty.consigneeContactNumber) numbers.push(builty.consigneeContactNumber)
  } else {
    if (builty.consignerContactNumber) numbers.push(builty.consignerContactNumber)
    if (builty.consigneeContactNumber) numbers.push(builty.consigneeContactNumber)
  }

  return [...new Set(numbers.map(normalizePhoneNumber).filter(Boolean))]
}

function resolveRecipientName(normalizedPhone, builty = {}) {
  if (!normalizedPhone || !builty) return 'User'
  const consignerPhone = normalizePhoneNumber(builty.consignerContactNumber)
  const consigneePhone = normalizePhoneNumber(builty.consigneeContactNumber)

  if (consignerPhone && normalizedPhone === consignerPhone && builty.consignerName) {
    return String(builty.consignerName).trim()
  }
  if (consigneePhone && normalizedPhone === consigneePhone && builty.consigneeName) {
    return String(builty.consigneeName).trim()
  }
  return 'User'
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
  pdfMimeType = null,
  config: configOverride = null,
  throwOnError = false,
}) {
  try {
    const config =
      configOverride ||
      (await resolveWhatsAppConfig({
        supervisorId: builty?.supervisorId,
        supervisorModel: builty?.supervisorModel,
      }))

    if (!config || config.disabled) {
      return {
        skipped: true,
        reason: config?.disabled
          ? 'WhatsApp notifications are disabled for this account'
          : 'WhatsApp credentials not configured for this account',
      }
    }

    const targetNumbers = resolveStageRecipients(stage, builty, recipients)
    if (targetNumbers.length === 0) {
      return { skipped: true, reason: 'No valid recipient mobile numbers' }
    }

    const templateEnvKey = `WHATSAPP_TEMPLATE_${stage}`
    const templateName = (config.templates?.[stage] || process.env[templateEnvKey] || '').trim()

    let uploadedMediaId = null
    const resolvedFileName = pdfFileName || `${builty?.tpNo || 'bilty-lr'}.pdf`
    const resolvedMimeType = pdfMimeType || 'application/pdf'
    if (pdfBuffer) {
      uploadedMediaId = await uploadMedia({
        buffer: pdfBuffer,
        fileName: resolvedFileName,
        mimeType: resolvedMimeType,
        config,
      })
    }

    const results = []
    for (const to of targetNumbers) {
      try {
        const recipientName = resolveRecipientName(to, builty)
        const messageText = buildStageMessage(stage, {
          builty,
          driver,
          extra: { ...extra, recipientName },
        })
        let resData
        let messageType = 'text'
        if (uploadedMediaId) {
          if (resolvedMimeType.startsWith('image/')) {
            messageType = 'image'
            resData = await sendImageByMediaId({
              to,
              mediaId: uploadedMediaId,
              caption: messageText,
              config,
            })
          } else {
            messageType = 'document'
            resData = await sendDocumentByMediaId({
              to,
              mediaId: uploadedMediaId,
              fileName: resolvedFileName,
              caption: messageText,
              config,
            })
          }
        } else if (pdfUrl) {
          messageType = 'document'
          resData = await sendDocumentByUrl({
            to,
            link: pdfUrl,
            fileName: resolvedFileName,
            caption: messageText,
            config,
          })
        } else if (config.useTemplates && templateName) {
          messageType = 'template'
          resData = await sendTemplateMessage({
            to,
            templateName,
            languageCode: config.templateLanguage || process.env.WHATSAPP_TEMPLATE_LANG || 'en',
            config,
          })
        } else {
          messageType = 'text'
          const hasKataPautiLink =
            (stage === CONSIGNMENT_STAGES.LOADING_COMPLETED &&
              Boolean(extra.kataPautiUrl || builty?.loadingKataPautiUrl)) ||
            (stage === CONSIGNMENT_STAGES.UNLOADING_COMPLETED &&
              Boolean(extra.kataPautiUrl || builty?.unloadingKataPautiUrl))
          resData = await sendTextMessage({
            to,
            body: messageText,
            previewUrl: hasKataPautiLink,
            config,
          })
        }

        const msg = resData?.messages?.[0]
        const wamid = msg?.id || undefined
        const initialStatus =
          msg?.message_status === 'sent' ? 'sent' : 'accepted'
        console.log(
          `[WhatsApp] Success stage=${stage} to=${to} id=${wamid || 'N/A'} status=${initialStatus}`,
        )

        try {
          await WhatsAppMessageLog.create({
            ...(wamid ? { wamid } : {}),
            supervisorId: builty?.supervisorId || null,
            supervisorModel: builty?.supervisorModel || null,
            builtyId: builty?._id || null,
            tpNo: builty?.tpNo || '',
            stage,
            documentType: extra?.documentType || '',
            recipient: to,
            recipientName,
            messageType,
            phoneNumberId: config.phoneNumberId || '',
            status: initialStatus,
            ...(initialStatus === 'sent' ? { sentAt: new Date() } : {}),
            statusHistory: [{ status: initialStatus, timestamp: new Date() }],
          })
        } catch (logErr) {
          console.error('[WhatsApp] Failed to persist message log:', logErr.message)
        }

        results.push({ to, success: true, wamid, response: resData })
      } catch (err) {
        const apiErr = err.response?.data || err.message
        const errObj = err.response?.data?.error || {}
        const errorCode = errObj.code ? String(errObj.code) : ''
        const errorMessage =
          errObj.message || (typeof apiErr === 'string' ? apiErr : err.message)
        console.error(`[WhatsApp] Failed stage=${stage} to=${to}:`, apiErr)

        try {
          await WhatsAppMessageLog.create({
            supervisorId: builty?.supervisorId || null,
            supervisorModel: builty?.supervisorModel || null,
            builtyId: builty?._id || null,
            tpNo: builty?.tpNo || '',
            stage,
            documentType: extra?.documentType || '',
            recipient: to,
            recipientName: resolveRecipientName(to, builty),
            messageType: uploadedMediaId || pdfUrl ? 'document' : 'text',
            phoneNumberId: config.phoneNumberId || '',
            status: 'failed',
            errorCode,
            errorMessage,
            errorDetails: apiErr,
            failedAt: new Date(),
            statusHistory: [
              {
                status: 'failed',
                timestamp: new Date(),
                errorCode,
                errorMessage,
              },
            ],
          })
        } catch (logErr) {
          console.error('[WhatsApp] Failed to persist error log:', logErr.message)
        }

        results.push({ to, success: false, error: apiErr })
      }
    }

    return { stage, results }
  } catch (error) {
    console.error(
      `[WhatsApp] Error in sendConsignmentLifecycleNotification (${stage}):`,
      error.message,
    )
    if (throwOnError) throw error
    return { stage, error: error.message, results: [] }
  }
}

module.exports = {
  CONSIGNMENT_STAGES,
  getConfig,
  resolveWhatsAppConfig,
  hasWhatsAppAccess,
  normalizePhoneNumber,
  sendTextMessage,
  sendTemplateMessage,
  uploadMedia,
  sendDocumentByMediaId,
  sendDocumentByUrl,
  buildStageMessage,
  resolveStageRecipients,
  sendConsignmentLifecycleNotification,
}
