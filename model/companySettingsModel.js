const { maintenanceDB } = require("../database/database");
const mongoose = require("mongoose");

const companySettingsSchema = new mongoose.Schema(
  {
    supervisorId: {
      type: mongoose.Schema.Types.ObjectId,
      required: true,
      unique: true,
      index: true,
    },
    companyLogoUrl: {
      type: String,
      default: null,
    },
    companyLogoPath: {
      type: String,
      default: null,
    },
    companyName: {
      type: String,
      default: "",
    },
    address: {
      type: String,
      default: "",
    },
    mobileNumber: {
      type: String,
      default: "",
    },
    gstNumber: {
      type: String,
      default: "",
    },
    email: {
      type: String,
      default: "",
    },
  },
  {
    timestamps: {
      currentTime: () => {
        const now = new Date();
        const istOffset = 5.5 * 60 * 60 * 1000;
        return new Date(now.getTime() + istOffset);
      },
    },
  }
);

const CompanySettings = maintenanceDB.model("CompanySettings", companySettingsSchema);
module.exports = CompanySettings;
