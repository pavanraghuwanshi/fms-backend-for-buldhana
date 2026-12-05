const uploadWhatsappPdf = require("../utils/uploadWhatsappPdf");
const sendWhatsappPdfByMediaId = require("../utils/sendWhatsappPdfByMediaId");
const { logAction } = require("../utils/logger");
const {
  resolveWhatsAppConfig,
  uploadMedia,
  sendDocumentByMediaId,
} = require("../services/whatsappService");

const ROLE_TYPE_TO_MODEL = {
  school: "School",
  branch: "Branch",
  branchGroup: "BranchGroup",
};

exports.sendInvoiceWhatsapp = async (req, res) => {
  try {
    const { consignerMobile, consigneeMobile, tpNo } = req.body;

    if (!consignerMobile && !consigneeMobile) {
      return res.status(400).json({
        message: "At least one mobile number is required",
      });
    }

    if (!req.file) {
      return res.status(400).json({ message: "PDF file is required" });
    }

    const fileName = `${tpNo || "builty-invoice"}.pdf`;

    const supervisorId =
      req.user.role === "user" ? req.user.id : req.user.supervisor || req.body.supervisorId;
    const supervisorModel =
      ROLE_TYPE_TO_MODEL[req.user.roleType] || req.body.supervisorModel || null;
    const config = await resolveWhatsAppConfig({ supervisorId, supervisorModel });

    if (!config || config.disabled) {
      return res.status(400).json({
        message: config?.disabled
          ? "WhatsApp notifications are disabled for this account"
          : "WhatsApp credentials are not configured for this account",
      });
    }

    const mediaId = await uploadMedia({
      buffer: req.file.buffer,
      fileName,
      mimeType: "application/pdf",
      config,
    });

    if (consignerMobile) {
      await sendDocumentByMediaId({
        to: consignerMobile,
        mediaId,
        fileName,
        caption: "Your TP/Builty invoice",
        config,
      });
    }

    if (consigneeMobile) {
      await sendDocumentByMediaId({
        to: consigneeMobile,
        mediaId,
        fileName,
        caption: "Your TP/Builty invoice",
        config,
      });
    }

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'SEND_WHATSAPP',
        module: 'BuiltyInvoice',
        recordId: null,
        oldData: null,
        newData: { consignerMobile, consigneeMobile, tpNo, mediaId, fileName },
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for sendInvoiceWhatsapp:", logError);
    }

    return res.status(200).json({
      message: "Invoice sent successfully on WhatsApp",
    });
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'SEND_WHATSAPP',
        module: 'BuiltyInvoice',
        recordId: null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) {}

    return res.status(500).json({
      message: "Error sending invoice on WhatsApp",
      error: error.message,
    });
  }
};