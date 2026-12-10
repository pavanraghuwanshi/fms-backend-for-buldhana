const Vehicleexpense = require("../model/vehicleExpensesModel.js");
const Driver = require("../model/driverModel.js");
const Trip = require("../model/tripModel.js");
const Builty = require("../model/builtyModel.js");
const { compressImage, resolveTripAndActiveBuilty } = require("../utils/helperFunctions.js");
const Tyre = require("../model/tyre.js");
const WalletLedger = require("../model/WalletLedger");
const TyreBillImage = require("../model/tyreBillImage.js");
const Service = require("../model/serviceModel.js");
const ServiceBillImage = require("../model/serviceImageModel.js");
const DriverExpense = require("../model/driverExpenseModel.js");
const VehicleExpenseImage = require("../model/vehicleExpenseImageModel.js");
const DriverExpenseImage = require("../model/driverExpenseImageModel.js");
const { withdrawFundsForDriver, updateLedgerForAmountChange } = require("./ledgerController.js");
const { notifySupervisorVehicleExpense } = require("../services/notificationService.js");
const { logAction } = require("../utils/logger.js");
const mongoose = require("mongoose");

exports.addExpense = async (req, res) => {
  try {
    if (req.user.role !== "driver" && req.user.role !== "user") return res.status(403).json({ success: false, message: "Unauthorized access" });
    let driverId;
    const { amount, expenseType, date, vendor, fuel, description, paymentMode, location, lat, long, bhattaDay } = req.body;

    if (req.user.role === "driver") driverId = req.user.id;
    else if (req.user.role === "user" || req.user.role === "worker") driverId = req.body.driverId;

    if (!driverId) return res.status(400).json({ message: "Driver ID is required" });
    const driver = await Driver.findById(driverId).populate("deviceId", "vehicleNumber");
    if (!driver || !driver?.deviceId) return res.status(400).json({ message: "Driver not found or no assigned vehicle" });

    const billImg = req.files?.["billImg"]?.[0];
    let billImgId = null;

    if (billImg) {
      const { base64Data, contentType } = await compressImage(billImg);
      const imgDoc = new VehicleExpenseImage({ base64Data, contentType });
      await imgDoc.save();
      billImgId = imgDoc._id;
    }

    const { trip, activeBuiltyId } = await resolveTripAndActiveBuilty(req.body.builtyId, driver);

    const expense = new Vehicleexpense({
      driverId,
      deviceId: driver.deviceId._id,
      vehicleName: driver.deviceId.vehicleNumber,
      amount,
      expenseType,
      date,
      vendor,
      fuel: fuel !== undefined ? fuel : undefined,
      bhattaDay: bhattaDay !== undefined ? Number(bhattaDay) : undefined,
      description,
      billImg: billImgId,
      paymentMode,
      location,
      lat,
      long,
      builtyId: activeBuiltyId
    });
    await expense.save();

    await withdrawFundsForDriver({
      driverId: driverId,
      supervisorId: trip?.supervisorId || driver.supervisor,
      vehicleId: driver.deviceId._id,
      amount: amount,
      tripId: trip?._id || driver.currentTripId,
      builtyId: activeBuiltyId,
      actionBy: req.user.id,
      expenseModel: "Vehicleexpense",
      expenseId: expense._id
    });

    const targetTripId = trip ? trip._id : driver.currentTripId;
    if (targetTripId) {
      await Trip.findByIdAndUpdate(targetTripId, { $inc: { spentAmount: amount } });
    }

    const targetSupervisorId = trip?.supervisorId || driver.supervisor;
    const targetSupervisorModel = driver?.supervisorModel || trip?.supervisorModel;
    if (targetSupervisorId) {
      notifySupervisorVehicleExpense(targetSupervisorId, targetSupervisorModel, driver, expense).catch((error) => {
        console.error("Async vehicle expense notification error:", error);
      });
    }

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'CREATE',
        module: 'VehicleExpense',
        recordId: expense._id,
        oldData: null,
        newData: expense && typeof expense.toObject === 'function' ? expense.toObject() : expense,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for addExpense (VehicleExpense):", logError);
    }

    return res.status(201).json({ success: true, message: "Expense added successfully", expense });
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'CREATE',
        module: 'VehicleExpense',
        recordId: null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) {}

    return res.status(500).json({ success: false, message: "Error adding expense", error: error.message });
  }
};


exports.getAllExpenses = async (req, res) => {
  try {
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, parseInt(req.query.limit, 10) || 10);
    const skip = (page - 1) * limit;
    const { search, startDate, endDate, supervisor, supervisorId, driverId, vehicleId, deviceId, month, builtyId } = req.query;

    const buildQuery = async (baseQuery = {}) => {
      const query = { ...baseQuery };

      if (month) {
        const [y, m] = String(month).split("-").map(Number);
        if (y && m) {
          query.date = {
            $gte: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)),
            $lte: new Date(Date.UTC(y, m, 0, 23, 59, 59, 999)),
          };
        }
      } else if (startDate && endDate) {
        const start = new Date(startDate);
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.date = { $gte: start, $lte: end };
      }

      if (builtyId) {
        query.builtyId = builtyId;
      }

      if (driverId && req.user.role !== "driver") {
        if (Array.isArray(query.driverId?.$in)) {
          query.driverId = {
            $in: query.driverId.$in.filter((id) => id.toString() === String(driverId)),
          };
        } else {
          query.driverId = driverId;
        }
      }

      const effectiveVehicleId = deviceId || vehicleId;
      if (effectiveVehicleId) {
        query.deviceId = effectiveVehicleId;
      }

      if (search && String(search).trim()) {
        const regex = new RegExp(String(search).trim(), "i");
        const matchedDrivers = await Driver.find({ name: regex }).select("_id");
        const matchedDriverIds = matchedDrivers.map((d) => d._id);

        const searchOr = [
          { vendor: regex },
          { vehicleName: regex },
          { expenseType: regex },
          { location: regex },
          { description: regex },
          { paymentMode: regex },
        ];
        if (matchedDriverIds.length > 0) {
          searchOr.push({ driverId: { $in: matchedDriverIds } });
        }
        query.$or = searchOr;
      }

      return query;
    };

    const sendResult = async (query, populateDriver = true) => {
      if (!hasPagination) {
        let q = Vehicleexpense.find(query)
          .populate("deviceId", "vehicleNumber")
          .select("-__v")
          .sort({ createdAt: -1 });
        if (populateDriver) {
          q = q.populate("driverId", "name currentVehicleName supervisor deviceId");
        }
        const expenses = await q;
        return res.status(200).json(expenses);
      }

      let q = Vehicleexpense.find(query)
        .populate("deviceId", "vehicleNumber")
        .select("-__v")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit);
      if (populateDriver) {
        q = q.populate("driverId", "name currentVehicleName supervisor deviceId");
      }

      const [expenses, total] = await Promise.all([q, Vehicleexpense.countDocuments(query)]);
      return res.status(200).json({
        data: expenses,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      });
    };

    if (req.user.role === "superadmin") {
      const effectiveSupervisor = supervisor || supervisorId;
      const driverQuery = effectiveSupervisor ? { supervisor: effectiveSupervisor } : {};

      const drivers = await Driver.find(driverQuery).select("_id");
      if (drivers.length === 0) {
        return hasPagination
          ? res.status(200).json({ data: [], total: 0, page, limit, totalPages: 1 })
          : res.status(200).json({ success: true, expenses: [], message: "No driver found." });
      }

      const query = await buildQuery({
        driverId: { $in: drivers.map((d) => d._id) },
      });
      return await sendResult(query);
    } else if (req.user.role === "user" || req.user.role === "worker") {
      const resolvedSupervisorId = req.user.role === "worker" ? req.user.supervisor : req.user.id;

      const drivers = await Driver.find({ supervisor: resolvedSupervisorId }).select("_id");
      if (drivers.length === 0) {
        return hasPagination
          ? res.status(200).json({ data: [], total: 0, page, limit, totalPages: 1 })
          : res.status(404).json({ message: "No driver found." });
      }

      const query = await buildQuery({
        driverId: { $in: drivers.map((d) => d._id) },
      });
      return await sendResult(query);
    } else if (req.user.role === "driver") {
      const query = await buildQuery({ driverId: req.user.id });
      return await sendResult(query, false);
    } else {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching expenses",
      error: error.message,
    });
  }
};

exports.updateExpense = async (req, res) => {
  try {
    if (req.user.role !== "driver" && req.user.role !== "user") {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }

    let driverId;
    const { amount, expenseType, date, vendor, fuel, description, paymentMode, location, lat, long, bhattaDay } = req.body;

    if (req.user.role === "driver") driverId = req.user.id;
    else if (req.user.role === "user" || req.user.role === "worker") driverId = req.body.driverId;

    if (!driverId) {
      return res.status(400).json({ message: "Driver ID is required" });
    }

    const driver = await Driver.findById(driverId).populate("deviceId", "vehicleNumber");
    if (!driver || !driver?.deviceId) {
      return res.status(400).json({ message: "Driver not found or no assigned vehicle" });
    }

    const expense = await Vehicleexpense.findById(req.params.id).populate("driverId", "currentTripId");
    if (!expense) {
      return res.status(404).json({ success: false, message: "Expense not found" });
    }

    const oldExpenseSnapshot = expense && typeof expense.toObject === 'function' ? expense.toObject() : expense;

    if (expense.driverId._id.toString() !== driverId.toString()) {
      return res.status(403).json({
        message: "Unauthorized: Expense does not belong to the specified driver",
      });
    }

    let billImgId = expense.billImg;
    const billImg = req.files?.["billImg"]?.[0];

    if (billImg) {
      const { base64Data, contentType } = await compressImage(billImg);

      if (billImgId) {
        await VehicleExpenseImage.findByIdAndUpdate(billImgId, {
          base64Data,
          contentType,
        });
      } else {
        const newImage = new VehicleExpenseImage({ base64Data, contentType });
        const savedImg = await newImage.save();
        billImgId = savedImg._id;
      }
    }

    const updateData = {
      vehicleId: driver.deviceId._id,
      vehicleName: driver.deviceId.vehicleNumber,
      ...(amount !== undefined && { amount }),
      ...(expenseType !== undefined && { expenseType }),
      ...(date !== undefined && { date }),
      ...(vendor !== undefined && { vendor }),
      ...(fuel !== undefined && { fuel: fuel !== "" && fuel !== null ? Number(fuel) : fuel }),
      ...(bhattaDay !== undefined && { bhattaDay: Number(bhattaDay) }),
      ...(description !== undefined && { description }),
      ...(billImgId && { billImg: billImgId }),
      ...(paymentMode !== undefined && { paymentMode }),
      ...(location !== undefined && { location }),
      ...(lat !== undefined && { lat }),
      ...(long !== undefined && { long }),
    };

    const existingExpense = await Vehicleexpense.findByIdAndUpdate(
      req.params.id,
      updateData,
      { new: false }
    ).populate("driverId", "currentTripId");

    if (!existingExpense) {
      return res.status(404).json({ success: false, message: "Expense not found" });
    }

    const amountDifference =
      amount !== undefined ? Number(amount) - Number(existingExpense.amount || 0) : 0;

    if (amount !== undefined && amountDifference !== 0) {
      await Trip.findByIdAndUpdate(existingExpense.driverId.currentTripId, {
        $inc: { spentAmount: amountDifference },
      });

      // Added the ledger update logic here
      try {
        await updateLedgerForAmountChange(
          req.params.id,    // expenseId
          amount,           // newAmount
          req.user.id       // actionBy
        );
        console.log("Ledger updated successfully");
      } catch (error) {
        console.error("Ledger update failed:", error.message);
      }
    }

    try {
      const updatedExpenseDoc = await Vehicleexpense.findById(req.params.id).lean();
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'UPDATE',
        module: 'VehicleExpense',
        recordId: req.params.id,
        oldData: oldExpenseSnapshot,
        newData: updatedExpenseDoc,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for updateExpense (VehicleExpense):", logError);
    }

    return res.json({
      success: true,
      message: "Expense updated successfully",
    });
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'UPDATE',
        module: 'VehicleExpense',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) {}

    return res.status(500).json({
      success: false,
      message: "Error updating expense",
      error: error.message,
    });
  }
};

exports.deleteExpense = async (req, res) => {
  try {
    const expenseId = req.params.id;

    const deletedExpense = await Vehicleexpense.findById(expenseId);
    if (!deletedExpense) {
      return res.status(404).json({ success: false, message: "Expense not found" });
    }

    const oldExpenseSnapshot = deletedExpense && typeof deletedExpense.toObject === 'function' ? deletedExpense.toObject() : deletedExpense;

    const services = await Service.find({ expenseId: deletedExpense._id })
    for (const service of services) {
      if (service.serviceImg) {
        await ServiceBillImage.findByIdAndDelete(service.serviceImg)
      }
    }
    await Service.deleteMany({ expenseId: deletedExpense._id });

    // If type is tyreWheel, delete tyres + tyre bill image
    if (deletedExpense.expenseType === "tyreWheel") {
      const tyres = await Tyre.find({ expenseId: deletedExpense._id });

      for (const tyre of tyres) {
        if (tyre.billImg) {
          await TyreBillImage.findByIdAndDelete(tyre.billImg);
        }
      }

      await Tyre.deleteMany({ expenseId: deletedExpense._id });
    }

    // Delete expense bill image
    if (deletedExpense.billImg) {
      await VehicleExpenseImage.findByIdAndDelete(deletedExpense.billImg);
    }

    // Now finally delete the main expense
    await Vehicleexpense.findByIdAndDelete(expenseId);
    const ledgerEntry = await WalletLedger.findOne({
      expenseId: new mongoose.Types.ObjectId(expenseId)
    });

    // 3. Delete only if it exists
    if (ledgerEntry) {
      await WalletLedger.deleteOne({ _id: ledgerEntry._id });
      console.log("Ledger entry found and deleted.");
    } else {
      console.log("No ledger entry found for this expenseId.");
    }

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'DELETE',
        module: 'VehicleExpense',
        recordId: expenseId,
        oldData: oldExpenseSnapshot,
        newData: null,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for deleteExpense (VehicleExpense):", logError);
    }

    return res.json({ success: true, message: "Expense deleted successfully" });

  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'DELETE',
        module: 'VehicleExpense',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) {}

    return res.status(500).json({
      success: false,
      message: "Error deleting expense",
      error: error.message,
    });
  }
};


exports.getExpenseByVehicleId = async (req, res) => {
  try {
    const vehicleId = req.params.id;
    const expenses = await Vehicleexpense.find({
      deviceId: vehicleId
    }).populate("driverId", "-_id name ").select("-__v").sort({ createdAt: -1 });
    if (expenses.length > 0) {
      return res.status(200).json(
        expenses.map((item) => {
          return {
            _id: item._id,
            driverName: item.driverId.name,
            amount: item.amount,
            expenseType: item.expenseType,
            date: item.date,
            vendor: item.vendor,
            description: item.description,
            paymentMode: item.paymentMode,
            billImg: item.billImg,
            location: item.location,
            lat: item.lat,
            long: item.long,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
          };
        })
      );
    } else {
      return res.status(404).json({ message: "No expenses found for this vehicle" });
    }
  } catch (error) {
    return res.status(500).json({ message: "Error fetching expenses", error: error.message });
  }
};

exports.getExpenseByDriverId = async (req, res) => {
  try {
    const driverId = req.params.id;
    const expenses = await Vehicleexpense.find({ driverId }).populate("driverId", "-_id name ").select("-billImg -__v");
    if (expenses.length > 0) {
      return res.status(200).json(
        expenses.map((item) => {
          return {
            _id: item._id,
            driverName: item.driverId.name,
            amount: item.amount,
            expenseType: item.expenseType,
            date: item.date,
            vendor: item.vendor,
            description: item.description,
            paymentMode: item.paymentMode,
            createdAt: item.createdAt,
            updatedAt: item.updatedAt,
            location: item.location,
            lat: item.lat,
            long: item.long
          };
        })
      );
    } else {
      return res.status(404).json({ message: "No expenses found for this driver" });
    }
  } catch (error) {
    return res.status(500).json({ message: "Error fetching expenses", error: error.message });
  }
};

exports.getExpensesByVehicle = async (req, res) => {
  try {
    const vehicleId = req.params.vehicleId;
    const expenses = await Vehicleexpense.find({ vehicleId }).sort({ createdAt: -1 }).lean();
    if (expenses.length === 0) {
      return res.status(404).json({
        success: false,
        message: "No expenses found for this vehicle",
      });
    }
    // Convert Buffer to Base64
    expenses.forEach((expense) => {
      expense.documents = expense.documents.map((doc) => ({
        filename: doc.filename,
        contentType: doc.contentType,
        base64: doc.data.toString("base64"),
      }));
    });

    return res.status(200).json({ success: true, expenses });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching expenses",
      error: error.message,
    });
  }
};

exports.getBillImageById = async (req, res) => {
  try {
    const imageId = req.params.id;
    let imageDoc = null;

    // Try finding in VehicleExpenseImage
    imageDoc = await VehicleExpenseImage.findById(imageId).select('-_id');

    // If not found, try in TyreBillImage
    if (!imageDoc) {
      imageDoc = await TyreBillImage.findById(imageId).select('-_id');
    }

    // If still not found, try in ServiceBillImage
    if (!imageDoc) {
      imageDoc = await ServiceBillImage.findById(imageId).select('-_id');
    }

    if (!imageDoc) {
      return res.status(404).json({ message: 'Image not found in any collection' });
    }

    return res.status(200).json(imageDoc);

  } catch (error) {
    return res.status(500).json({
      message: "Error retrieving image metadata",
      error: error.message,
    });
  }
};

exports.getExpenseByExpenseId = async (req, res) => {
  try {
    const expense = await Vehicleexpense.findById(req.params.id).select("vehicleName amount expenseType date vendor description paymentMode billImg location fuel bhattaDay createdAt");
    if (!expense) return res.status(404).json({ message: "Expense not found" });
    return res.status(200).json(expense)
  } catch (error) {
    return res.status(500).json({ message: "Error fetching expense" + error.message });
  }
};

exports.getTodayExpensesOfVehicleAndDriver = async (req, res) => {
  try {
    let fromDate = new Date(), toDate = new Date();

    fromDate.setHours(0, 0, 0, 0);
    fromDate = new Date(fromDate.getTime() + 5.5 * 60 * 60 * 1000);
    toDate.setHours(23, 59, 59, 999);
    toDate = new Date(toDate.getTime() + 5.5 * 60 * 60 * 1000);

    const startOfDay = new Date(fromDate);
    const endOfDay = new Date(toDate);

    if (req.user.role === "superadmin") {
      const { supervisorId } = req.query;
      const query = supervisorId ? { supervisor: supervisorId } : {}
      const drivers = await Driver.find(query).select('_id').lean();
      if (drivers.length === 0) return res.status(200).json({ success: true, data: [], message: "No driver found." });

      const [driverExpenses, vehicleExpenses] = await Promise.all([
        DriverExpense.find(
          {
            driverId: { $in: drivers },
            createdAt: { $gte: startOfDay, $lte: endOfDay }
          }
        ).populate("driverId", " -_id name supervisor").select("-__v -vehicleId -createdAt -updatedAt").sort({ createdAt: -1 }),
        Vehicleexpense.find(
          {
            driverId: { $in: drivers },
            createdAt: { $gte: startOfDay, $lte: endOfDay }
          }
        ).populate("driverId", " -_id name supervisor").select("-__v -vehicleId -createdAt -updatedAt").sort({ createdAt: -1 })
      ]);

      if (driverExpenses.length === 0 && vehicleExpenses.length === 0) return res.status(200).json({ success: true, data: [], message: "No expenses found for today." });
      return res.status(200).json(vehicleExpenses.concat(driverExpenses));
    } else if (req.user.role === "user" || req.user.role === "worker") {
      const drivers = await Driver.find({ supervisor: req.user.role === 'worker' ? req.user.supervisor : req.user.id }).select('_id').lean();
      if (drivers.length === 0) return res.status(200).json({ success: true, data: [], message: "No driver found." });

      const [driverExpenses, vehicleExpenses] = await Promise.all([
        DriverExpense.find(
          {
            driverId: { $in: drivers },
            createdAt: { $gte: startOfDay, $lte: endOfDay }
          }
        ).populate("driverId", " -_id name supervisor").select("-__v -vehicleId -createdAt -updatedAt").sort({ createdAt: -1 }),
        Vehicleexpense.find(
          {
            driverId: { $in: drivers },
            createdAt: { $gte: startOfDay, $lte: endOfDay }
          }
        ).populate("driverId", " -_id name supervisor").select("-__v -vehicleId -createdAt -updatedAt").sort({ createdAt: -1 })
      ]);

      if (driverExpenses.length === 0 && vehicleExpenses.length === 0) return res.status(200).json({ success: true, data: [], message: "No expenses found for today." });
      return res.status(200).json(vehicleExpenses.concat(driverExpenses));
    } else if (req.user.role === "driver") {
      const driverId = req.user.id;
      const [driverExpenses, vehicleExpenses] = await Promise.all([
        DriverExpense.find(
          {
            driverId,
            createdAt: { $gte: startOfDay, $lte: endOfDay }
          }
        ).populate("driverId", " -_id name supervisor").select("-__v -vehicleId -createdAt -updatedAt").sort({ createdAt: -1 }),
        Vehicleexpense.find(
          {
            driverId,
            createdAt: { $gte: startOfDay, $lte: endOfDay }
          }
        ).populate("driverId", " -_id name supervisor").select("-__v -vehicleId -createdAt -updatedAt").sort({ createdAt: -1 })
      ]);

      if (driverExpenses.length === 0 && vehicleExpenses.length === 0) return res.status(200).json({ success: true, data: [], message: "No expenses found for today." });
      return res.status(200).json(vehicleExpenses.concat(driverExpenses));
    } else {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: "Error fetching expenses",
      error: error.message,
    });
  }
};

exports.getCommonBillImage = async (req, res) => {
  try {
    const { imageId, expenseType } = req.query;

    let imageDoc;
    if (expenseType === "driverExpense") {
      imageDoc = await DriverExpenseImage.findById(imageId);
    }
    else if (expenseType === "vehicleExpense") {
      imageDoc = await VehicleExpenseImage.findById(imageId);
    }
    else return res.status(400).json({ message: "Invalid expenseType. Use 'driver' or 'vehicle'." });
    if (!imageDoc) return res.status(404).json({ message: "Image not found" });

    return res.status(200).json(imageDoc)
  } catch (error) {
    console.error("Error fetching image:", error);
    return res.status(500).json({ message: "Error fetching image", error: error.message });
  }
};
