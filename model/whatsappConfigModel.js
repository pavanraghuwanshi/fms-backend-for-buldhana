const mongoose = require("mongoose");
const { maintenanceDB } = require("../database/database");

const whatsappConfigSchema = new mongoose.Schema(
  {
    supervisorId: {
      type: mongoose.Schema.Types.ObjectId,
      refPath: "supervisorModel",
      required: true,
      index: true,
    },
    supervisorModel: {
      type: String,
      required: true,
      enum: ["School", "Branch", "BranchGroup"],
    },
    phoneNumberId: {
      type: String,
      required: false,
      trim: true,
      default: "",
    },
    encryptedAccessToken: {
      type: String,
      required: false,
      default: "",
    },
    wabaId: {
      type: String,
      trim: true,
      default: "",
    },
    verifyToken: {
      type: String,
      trim: true,
      default: "",
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    useTemplates: {
      type: Boolean,
      default: false,
    },
    templateLanguage: {
      type: String,
      trim: true,
      default: "en",
    },
    templates: {
      type: Map,
      of: String,
      default: {},
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      default: null,
    },
    updatedByRole: {
      type: String,
      default: "",
    },
  },
  { timestamps: true }
);

whatsappConfigSchema.index(
  { supervisorId: 1, supervisorModel: 1 },
  { unique: true }
);

const WhatsAppConfig = maintenanceDB.model(
  "WhatsAppConfig",
  whatsappConfigSchema
);

module.exports = WhatsAppConfig;
