const mongoose = require("mongoose");
const Builty = require("../model/builtyModel");
const Trip = require("../model/tripModel");
const DriverExpense = require("../model/driverExpenseModel");
const Vehicleexpense = require("../model/vehicleExpensesModel");
const WalletLedger = require("../model/WalletLedger");

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Converts a date input to midnight UTC timestamp of its IST calendar day.
 */
const getISTDayTimestamp = (dateInput) => {
  if (!dateInput) return null;
  const d = new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  const istDate = new Date(d.getTime() + IST_OFFSET_MS);
  istDate.setUTCHours(0, 0, 0, 0);
  return istDate.getTime();
};

/**
 * Computes inclusive bhatta days in IST for a builty and its linked trip.
 */
const calculateBhattaDays = (builty, trip) => {
  const startDate =
    trip?.loadingStartDate ||
    builty.dispatchDate ||
    trip?.date ||
    builty.date ||
    builty.createdAt;
  const endDate = trip?.unloadingEndDate || builty.completedAt || new Date();

  const startISTDay = getISTDayTimestamp(startDate);
  const endISTDay = getISTDayTimestamp(endDate);

  if (startISTDay === null || endISTDay === null) return 0;
  return Math.max(1, Math.floor((endISTDay - startISTDay) / MS_PER_DAY) + 1);
};

/**
 * Builds role-scoped MongoDB query for builty savings endpoints.
 */
const buildBuiltySavingsQuery = (req) => {
  const query = {};
  const { role } = req.user;

  if (role === "user") {
    query.supervisorId = req.user.id;
  } else if (role === "worker") {
    query.supervisorId = req.user.supervisor;
  } else if (role === "driver") {
    query.driverId = req.user.id;
  } else if (role === "superadmin" && req.query.supervisorId) {
    query.supervisorId = req.query.supervisorId;
  }

  const { driverId, builtyId, tpNo, vehicleId, status, startDate, endDate, search } = req.query;

  if (role !== "driver" && driverId && mongoose.Types.ObjectId.isValid(driverId)) {
    query.driverId = new mongoose.Types.ObjectId(driverId);
  }
  if (builtyId && mongoose.Types.ObjectId.isValid(builtyId)) {
    query._id = new mongoose.Types.ObjectId(builtyId);
  }
  if (vehicleId && mongoose.Types.ObjectId.isValid(vehicleId)) {
    query.vehicleId = new mongoose.Types.ObjectId(vehicleId);
  }
  if (tpNo && tpNo.trim()) {
    query.tpNo = { $regex: tpNo.trim(), $options: "i" };
  }
  if (status) {
    query.status = status;
  }

  if (startDate || endDate) {
    query.date = {};
    if (startDate) query.date.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      query.date.$lte = end;
    }
  }

  if (search && search.trim()) {
    const regex = { $regex: search.trim(), $options: "i" };
    query.$or = [
      { tpNo: regex },
      { docNo: regex },
      { vehicleNumber: regex },
      { pickupLocation: regex },
      { destinationLocation: regex },
    ];
  }

  return query;
};

/**
 * Aggregates driver expenses, vehicle expenses, wallet ledger, and trips for a list of builty IDs.
 */
const fetchAggregatedBuiltyFinancials = async (builtyIds) => {
  if (!builtyIds.length) {
    return {
      tripMap: new Map(),
      driverExpenseMap: new Map(),
      vehicleExpenseMap: new Map(),
      ledgerMap: new Map(),
    };
  }

  const objectIds = builtyIds.map((id) => new mongoose.Types.ObjectId(id));

  const [trips, driverExpenses, vehicleExpenses, ledgerEntries] = await Promise.all([
    Trip.find({
      $or: [{ builtyId: { $in: objectIds } }, { builtyIds: { $in: objectIds } }],
    })
      .select("_id tripId builtyId builtyIds loadingStartDate unloadingEndDate date createdAt status")
      .lean(),

    DriverExpense.aggregate([
      { $match: { builtyId: { $in: objectIds } } },
      {
        $group: {
          _id: "$builtyId",
          totalAmount: { $sum: "$amount" },
          cashAmount: {
            $sum: { $cond: [{ $eq: ["$paymentMode", "cash"] }, "$amount", 0] },
          },
          count: { $sum: 1 },
        },
      },
    ]),

    Vehicleexpense.aggregate([
      { $match: { builtyId: { $in: objectIds } } },
      {
        $group: {
          _id: "$builtyId",
          totalAmount: { $sum: "$amount" },
          count: { $sum: 1 },
        },
      },
    ]),

    WalletLedger.aggregate([
      { $match: { builtyId: { $in: objectIds } } },
      {
        $group: {
          _id: "$builtyId",
          totalDeposits: {
            $sum: { $cond: [{ $eq: ["$type", "DEPOSIT"] }, "$amount", 0] },
          },
          totalWithdrawals: {
            $sum: { $cond: [{ $eq: ["$type", "WITHDRAW"] }, { $abs: "$amount" }, 0] },
          },
        },
      },
    ]),
  ]);

  const tripMap = new Map();
  for (const trip of trips) {
    if (trip.builtyId) tripMap.set(trip.builtyId.toString(), trip);
    if (Array.isArray(trip.builtyIds)) {
      for (const bId of trip.builtyIds) {
        if (bId) tripMap.set(bId.toString(), trip);
      }
    }
  }

  const toMap = (rows) => new Map(rows.map((r) => [r._id.toString(), r]));

  return {
    tripMap,
    driverExpenseMap: toMap(driverExpenses),
    vehicleExpenseMap: toMap(vehicleExpenses),
    ledgerMap: toMap(ledgerEntries),
  };
};

/**
 * Computes the driver saving breakdown for a single builty document.
 */
const computeBuiltySavingRecord = (builty, { tripMap, driverExpenseMap, vehicleExpenseMap, ledgerMap }) => {
  const idStr = builty._id.toString();
  const trip = tripMap.get(idStr) || null;
  const drvExp = driverExpenseMap.get(idStr) || { totalAmount: 0, cashAmount: 0, count: 0 };
  const vehExp = vehicleExpenseMap.get(idStr) || { totalAmount: 0, count: 0 };
  const ledger = ledgerMap.get(idStr) || { totalDeposits: 0, totalWithdrawals: 0 };

  const ledgerDeposit = Number(ledger.totalDeposits) || 0;

  // Match TripBuiltyReport.jsx: office advance (vehicleExpenseAmount / officeAdvance / ledger deposit) + party advance (partyAdvance / advanceAmount)
  const officeAdvance =
    Number(builty.officeAdvance) ||
    Number(builty.vehicleExpenseAmount) ||
    ledgerDeposit ||
    0;
  const partyAdvance =
    Number(builty.partyAdvance) ||
    Number(builty.advanceAmount) ||
    0;
  const receivedInAdvance = officeAdvance + partyAdvance;

  const driverBhattaPerDay = Number(builty.driverBhatta) || 0;
  const bhattaDays = calculateBhattaDays(builty, trip);
  const totalBhatta = driverBhattaPerDay * bhattaDays;

  const totalGot = receivedInAdvance + totalBhatta;

  const driverExpenseTotal = Number(drvExp.totalAmount) || 0;
  const vehicleExpenseTotal = Number(vehExp.totalAmount) || 0;
  const totalSpent = driverExpenseTotal + vehicleExpenseTotal;

  const savedAmount = totalGot - totalSpent;
  const savingStatus = savedAmount > 0 ? "saved" : savedAmount < 0 ? "overspent" : "settled";

  return {
    builtyId: builty._id,
    tpNo: builty.tpNo,
    date: builty.date,
    status: builty.status,
    vehicleNumber: builty.vehicleNumber,
    driver: builty.driverId || null,
    officeAdvance,
    partyAdvance,
    receivedInAdvance,
    driverBhattaPerDay,
    bhattaDays,
    totalBhatta,
    totalGot,
    totalSpent,
    savedAmount,
    savingStatus,
  };
};

/**
 * GET /api/builty/driver-savings
 * Returns per-TP builty driver savings (advance, bhatta, got, spent, saved) with pagination and overall summary.
 */
exports.getDriverSavingsPerBuilty = async (req, res) => {
  try {
    if (!["superadmin", "user", "worker", "driver"].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.max(1, Number(req.query.limit || 10));
    const skip = (page - 1) * limit;

    const query = buildBuiltySavingsQuery(req);

    const [allMatchedBuiltys, pagedBuiltys] = await Promise.all([
      Builty.find(query)
        .select("_id officeAdvance partyAdvance advanceAmount vehicleExpenseAmount driverBhatta dispatchDate completedAt date createdAt")
        .lean(),
      Builty.find(query)
        .select(
          "_id tpNo date dispatchDate completedAt status vehicleNumber driverId officeAdvance partyAdvance advanceAmount vehicleExpenseAmount driverBhatta createdAt"
        )
        .populate("driverId", "name contactNumber")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const allIds = allMatchedBuiltys.map((b) => b._id);
    const financials = await fetchAggregatedBuiltyFinancials(allIds);

    const summary = allMatchedBuiltys.reduce(
      (acc, builty) => {
        const record = computeBuiltySavingRecord(builty, financials);
        acc.totalReceivedInAdvance += record.receivedInAdvance;
        acc.totalBhatta += record.totalBhatta;
        acc.totalGot += record.totalGot;
        acc.totalSpent += record.totalSpent;
        acc.totalSaved += record.savedAmount;
        return acc;
      },
      {
        totalBuiltys: allMatchedBuiltys.length,
        totalReceivedInAdvance: 0,
        totalBhatta: 0,
        totalGot: 0,
        totalSpent: 0,
        totalSaved: 0,
      }
    );
    summary.savingStatus =
      summary.totalSaved > 0 ? "saved" : summary.totalSaved < 0 ? "overspent" : "settled";

    const builtys = pagedBuiltys.map((b) => computeBuiltySavingRecord(b, financials));

    return res.status(200).json({
      success: true,
      message: "Driver savings per TP builty fetched successfully",
      total: allMatchedBuiltys.length,
      page,
      limit,
      totalPages: Math.ceil(allMatchedBuiltys.length / limit),
      summary,
      builtys,
    });
  } catch (error) {
    console.error("Error in getDriverSavingsPerBuilty:", error);
    return res.status(500).json({
      success: false,
      message: "Error calculating driver savings per TP builty",
      error: error.message,
    });
  }
};

/**
 * GET /api/builty/driver-savings/:id
 * Returns driver saving calculation for a single TP builty.
 */
exports.getDriverSavingByBuiltyId = async (req, res) => {
  try {
    if (!["superadmin", "user", "worker", "driver"].includes(req.user.role)) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: "Invalid builty ID" });
    }

    const builty = await Builty.findById(id)
      .select(
        "_id tpNo date dispatchDate completedAt status vehicleNumber driverId supervisorId officeAdvance partyAdvance advanceAmount vehicleExpenseAmount driverBhatta createdAt"
      )
      .populate("driverId", "name contactNumber")
      .lean();

    if (!builty) {
      return res.status(404).json({ success: false, message: "Builty not found" });
    }

    const { role } = req.user;
    if (role === "driver" && builty.driverId?._id?.toString() !== req.user.id.toString()) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }
    if (role === "user" && builty.supervisorId?.toString() !== req.user.id.toString()) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }
    if (role === "worker" && builty.supervisorId?.toString() !== req.user.supervisor.toString()) {
      return res.status(403).json({ success: false, message: "Access denied" });
    }

    const financials = await fetchAggregatedBuiltyFinancials([builty._id]);
    const data = computeBuiltySavingRecord(builty, financials);

    return res.status(200).json({
      success: true,
      message: "Driver saving details fetched successfully",
      ...data,
    });
  } catch (error) {
    console.error("Error in getDriverSavingByBuiltyId:", error);
    return res.status(500).json({
      success: false,
      message: "Error fetching driver saving details",
      error: error.message,
    });
  }
};
