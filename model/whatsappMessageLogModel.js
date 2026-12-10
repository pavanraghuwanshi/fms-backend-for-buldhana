const mongoose = require('mongoose')
const { maintenanceDB } = require('../database/database')

const whatsappMessageLogSchema = new mongoose.Schema(
  {
    wamid: {
      type: String,
      trim: true,
      index: true,
      sparse: true,
    },
    supervisorId: {
      type: mongoose.Schema.Types.ObjectId,
      refPath: 'supervisorModel',
      default: null,
      index: true,
    },
    supervisorModel: {
      type: String,
      enum: ['School', 'Branch', 'BranchGroup', null],
      default: null,
    },
    builtyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Builty',
      default: null,
      index: true,
    },
    tpNo: {
      type: String,
      trim: true,
      default: '',
    },
    stage: {
      type: String,
      trim: true,
      default: '',
    },
    documentType: {
      type: String,
      trim: true,
      default: '',
    },
    recipient: {
      type: String,
      required: true,
      trim: true,
      index: true,
    },
    recipientName: {
      type: String,
      trim: true,
      default: '',
    },
    messageType: {
      type: String,
      enum: ['text', 'template', 'document', 'image'],
      default: 'text',
    },
    phoneNumberId: {
      type: String,
      trim: true,
      default: '',
    },
    status: {
      type: String,
      enum: ['accepted', 'sent', 'delivered', 'read', 'played', 'failed'],
      default: 'accepted',
      index: true,
    },
    errorCode: {
      type: String,
      trim: true,
      default: '',
    },
    errorMessage: {
      type: String,
      trim: true,
      default: '',
    },
    errorDetails: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    sentAt: {
      type: Date,
      default: null,
    },
    deliveredAt: {
      type: Date,
      default: null,
    },
    readAt: {
      type: Date,
      default: null,
    },
    failedAt: {
      type: Date,
      default: null,
    },
    lastWebhookAt: {
      type: Date,
      default: null,
    },
    statusHistory: [
      {
        status: { type: String },
        timestamp: { type: Date, default: Date.now },
        errorCode: { type: String, default: '' },
        errorMessage: { type: String, default: '' },
      },
    ],
  },
  { timestamps: true },
)

whatsappMessageLogSchema.index({ supervisorId: 1, createdAt: -1 })
whatsappMessageLogSchema.index({ builtyId: 1, createdAt: -1 })

const WhatsAppMessageLog = maintenanceDB.model(
  'WhatsAppMessageLog',
  whatsappMessageLogSchema,
)

module.exports = WhatsAppMessageLog
