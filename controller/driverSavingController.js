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
 * Computes despatchBhada, shortagePenalty, and unloadedBhada matching TripBuiltyReport.jsx.
 */
const calculateLegBhada = (builty) => {
  const rateType = builty.transportRateType || "";
  const isPerTon =
    rateType === "per_ton" ||
    rateType === "per_metric_ton" ||
    rateType === "ton" ||
    rateType === "mt";
  const divisor = isPerTon ? 1000 : 100;
  const rateNum = Number(builty.transportRateAmount || builty.freightRate || 0);

  const rawGrossKG = Number(
    builty.loadingLoadedWeight ||
      (builty.grossWeight && builty.grossWeight < 100 ? builty.grossWeight * 1000 : builty.grossWeight) ||
      0
  );
  const rawTareKG = Number(
    builty.loadingEmptyWeight ||
      (builty.tareWeight && builty.tareWeight < 100 ? builty.tareWeight * 1000 : builty.tareWeight) ||
      0
  );
  const bagW =
    builty.totalBagWeight !== undefined && builty.totalBagWeight !== null
      ? Number(builty.totalBagWeight)
      : (builty.products || []).reduce(
          (sum, p) =>
            sum + ((Number(p.bagWeight) || Number(builty.bagWeight) || 0) * (Number(p.totalBags) || 0)) / 1000,
          0
        );

  let despatchNetKG = 0;
  if (builty.loadingMaterialWeight !== undefined && builty.loadingMaterialWeight !== null && builty.loadingMaterialWeight !== "") {
    despatchNetKG = Number(builty.loadingMaterialWeight);
  } else if (rawGrossKG > 0 && rawTareKG > 0) {
    despatchNetKG = Math.max(0, rawGrossKG - rawTareKG - bagW);
  } else {
    despatchNetKG = rawGrossKG;
  }

  const despatchNet = despatchNetKG / divisor;

  const rawDelLoaded = Number(builty.deliveryLoadedWeight || 0);
  const rawDelEmpty = Number(builty.deliveryEmptyWeight || 0);
  const correctedDelGrossKG = Math.max(rawDelLoaded, rawDelEmpty);
  const correctedDelTareKG =
    rawDelLoaded > 0 && rawDelEmpty > 0 ? Math.min(rawDelLoaded, rawDelEmpty) : rawDelEmpty;

  let deliveryNetKG = 0;
  if (builty.deliveryMaterialWeight !== undefined && builty.deliveryMaterialWeight !== null && builty.deliveryMaterialWeight !== "") {
    deliveryNetKG = Math.abs(Number(builty.deliveryMaterialWeight));
  } else if (correctedDelGrossKG > 0 && correctedDelTareKG > 0) {
    deliveryNetKG = Math.max(0, correctedDelGrossKG - correctedDelTareKG - bagW);
  } else if (rawDelLoaded > 0) {
    deliveryNetKG = rawDelLoaded;
  } else {
    deliveryNetKG = despatchNetKG;
  }

  const deliveryNet = deliveryNetKG / divisor;
  const actualLoss = Math.max(0, despatchNet - deliveryNet);
  const rawDiscount = Number(builty.discountWeight || builty.discountAmount || 0);
  const shortAllow = rawDiscount >= 1 ? rawDiscount / divisor : rawDiscount;
  const shortWt = Math.max(0, actualLoss - shortAllow);

  const greenRate = Number(builty.shortageDeductionRate || 0);
  let shortagePenalty = 0;
  if (builty.paymentCutAmount && Number(builty.paymentCutAmount) > 0) {
    shortagePenalty = Number(builty.paymentCutAmount);
  } else if (shortWt > 0 && greenRate > 0) {
    shortagePenalty = shortWt * greenRate;
  }

  const despatchBhada = builty.fareAmount || (rateNum && despatchNet ? rateNum * despatchNet : 0);
  const unloadedBhada = Math.max(0, despatchBhada - shortagePenalty);

  return { despatchBhada, shortagePenalty, unloadedBhada };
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
      vehicleExpenseListMap: new Map(),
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
        },
      },
    ]),

    Vehicleexpense.find({ builtyId: { $in: objectIds } })
      .select("builtyId amount expenseType description")
      .lean(),

    WalletLedger.aggregate([
      { $match: { builtyId: { $in: objectIds } } },
      {
        $group: {
          _id: "$builtyId",
          totalDeposits: {
            $sum: { $cond: [{ $eq: ["$type", "DEPOSIT"] }, "$amount", 0] },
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

  const driverExpenseMap = new Map(driverExpenses.map((r) => [r._id.toString(), r.totalAmount || 0]));
  const ledgerMap = new Map(ledgerEntries.map((r) => [r._id.toString(), r.totalDeposits || 0]));

  const vehicleExpenseListMap = new Map();
  for (const ve of vehicleExpenses) {
    if (!ve.builtyId) continue;
    const key = ve.builtyId.toString();
    if (!vehicleExpenseListMap.has(key)) vehicleExpenseListMap.set(key, []);
    vehicleExpenseListMap.get(key).push(ve);
  }

  return {
    tripMap,
    driverExpenseMap,
    vehicleExpenseListMap,
    ledgerMap,
  };
};

/**
 * Computes total spent for a builty matching TripBuiltyReport.jsx (avoiding double-counting auto-created kata/loading expenses).
 */
const calculateBuiltySpent = (builty, driverExpenseTotal, vehicleExpenses) => {
  let loadKata = Number(builty.loadKataCharge || 0);
  let loadingVarai = Number(builty.loadingCharge || 0);
  let unloadKata = Number(builty.unLoadKataCharge || 0);
  let unloadingVarai = Number(builty.unLoadingCharge || 0);
  let otherVehicleExpenses = 0;

  for (const item of vehicleExpenses) {
    const amt = Math.abs(Number(item.amount || 0));
    if (!amt || Number.isNaN(amt)) continue;

    const lowerType = (item.expenseType || "").toLowerCase();
    const desc = (item.description || "").toLowerCase();
    const isAutoExpense = desc.includes("auto expense") || desc.includes("from builty");

    const isLoadKata =
      lowerType === "loadkata" ||
      lowerType === "load kata charge" ||
      (lowerType.includes("load") && lowerType.includes("kata") && !lowerType.includes("unload"));
    const isLoadingVarai =
      lowerType === "loadingvarai" ||
      lowerType === "loading charge" ||
      (lowerType.includes("loading") && !lowerType.includes("unloading") && !lowerType.includes("kata"));
    const isUnloadKata =
      lowerType === "unloadkata" ||
      lowerType === "unloading kata charge" ||
      (lowerType.includes("unload") && lowerType.includes("kata"));
    const isUnloadingVarai =
      lowerType === "unloadingvarai" ||
      lowerType === "unloading charge" ||
      (lowerType.includes("unloading") && !lowerType.includes("kata"));

    if (isLoadKata) {
      if (!isAutoExpense) loadKata += amt;
    } else if (isLoadingVarai) {
      if (!isAutoExpense) loadingVarai += amt;
    } else if (isUnloadKata) {
      if (!isAutoExpense) unloadKata += amt;
    } else if (isUnloadingVarai) {
      if (!isAutoExpense) unloadingVarai += amt;
    } else {
      otherVehicleExpenses += amt;
    }
  }

  return loadKata + loadingVarai + unloadKata + unloadingVarai + otherVehicleExpenses + driverExpenseTotal;
};

/**
 * Computes the driver saving breakdown for a single builty document matching TripBuiltyReport.jsx.
 */
const computeBuiltySavingRecord = (builty, { tripMap, driverExpenseMap, vehicleExpenseListMap, ledgerMap }) => {
  const idStr = builty._id.toString();
  const trip = tripMap.get(idStr) || null;
  const driverExpenseTotal = Number(driverExpenseMap.get(idStr) || 0);
  const vehicleExpenses = vehicleExpenseListMap.get(idStr) || [];
  const ledgerDeposit = Number(ledgerMap.get(idStr) || 0);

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

  const driverBhattaPerDay = Number(builty.driverBhatta || 0);
  const helperPerDay = Number(builty.helperAmount || 0);
  const bhattaDays = calculateBhattaDays(builty, trip);
  const totalBhatta = driverBhattaPerDay * bhattaDays;
  const totalHelper = helperPerDay * bhattaDays;

  const { unloadedBhada, shortagePenalty } = calculateLegBhada(builty);
  const commPct = Number(builty.driverCommissionPercentage || 0);
  const driverCommission =
    builty.driverCommissionType === "percentage" && commPct > 0
      ? Math.round((unloadedBhada * commPct) / 100)
      : Number(builty.driverCommissionAmount || 0);

  const totalSpent = calculateBuiltySpent(builty, driverExpenseTotal, vehicleExpenses);
  const totalGot = receivedInAdvance + totalBhatta;
  const savedAmount = totalGot - totalSpent;
  const savingStatus = savedAmount > 0 ? "saved" : savedAmount < 0 ? "overspent" : "settled";

  // TripBuiltyReport.jsx settlement balance
  const totalDriverClaim = totalSpent + totalBhatta + totalHelper + driverCommission;
  const driverNetBalance = totalDriverClaim - receivedInAdvance - shortagePenalty;

  return {
    builtyId: builty._id,
    tripId: trip?._id || null,
    uniqueTripId: trip?.tripId || null,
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
    helperPerDay,
    totalHelper,
    driverCommission,
    totalGot,
    totalSpent,
    savedAmount,
    savingStatus,
    totalDriverClaim,
    driverNetBalance,
  };
};

const BUILTY_SELECT_FIELDS = [
  "_id",
  "tpNo",
  "date",
  "dispatchDate",
  "completedAt",
  "status",
  "vehicleNumber",
  "driverId",
  "supervisorId",
  "officeAdvance",
  "partyAdvance",
  "advanceAmount",
  "vehicleExpenseAmount",
  "driverBhatta",
  "helperAmount",
  "driverCommissionType",
  "driverCommissionPercentage",
  "driverCommissionAmount",
  "loadKataCharge",
  "loadingCharge",
  "unLoadKataCharge",
  "unLoadingCharge",
  "transportRateAmount",
  "transportRateType",
  "freightRate",
  "fareAmount",
  "loadingLoadedWeight",
  "loadingEmptyWeight",
  "loadingMaterialWeight",
  "grossWeight",
  "tareWeight",
  "deliveryLoadedWeight",
  "deliveryEmptyWeight",
  "deliveryMaterialWeight",
  "discountWeight",
  "shortageDeductionRate",
  "paymentCutAmount",
  "bagWeight",
  "products",
  "createdAt",
].join(" ");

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
      Builty.find(query).select(BUILTY_SELECT_FIELDS).lean(),
      Builty.find(query)
        .select(BUILTY_SELECT_FIELDS)
        .populate("driverId", "name contactNumber")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const allIds = allMatchedBuiltys.map((b) => b._id);
    const financials = await fetchAggregatedBuiltyFinancials(allIds);

    // Deduplicate trip-level bhatta & helper in summary when multiple builtys share a trip
    const seenTripIds = new Set();
    const summary = allMatchedBuiltys.reduce(
      (acc, builty) => {
        const record = computeBuiltySavingRecord(builty, financials);
        const tripKey = record.tripId ? record.tripId.toString() : `builty:${record.builtyId.toString()}`;
        const isNewTrip = !seenTripIds.has(tripKey);
        if (isNewTrip) seenTripIds.add(tripKey);

        acc.totalReceivedInAdvance += record.receivedInAdvance;
        if (isNewTrip) {
          acc.totalBhatta += record.totalBhatta;
          acc.totalHelper += record.totalHelper;
        }
        acc.totalDriverCommission += record.driverCommission;
        acc.totalSpent += record.totalSpent;
        return acc;
      },
      {
        totalBuiltys: allMatchedBuiltys.length,
        totalReceivedInAdvance: 0,
        totalBhatta: 0,
        totalHelper: 0,
        totalDriverCommission: 0,
        totalGot: 0,
        totalSpent: 0,
        totalSaved: 0,
        totalDriverClaim: 0,
        driverNetBalance: 0,
      }
    );
    summary.totalGot = summary.totalReceivedInAdvance + summary.totalBhatta;
    summary.totalSaved = summary.totalGot - summary.totalSpent;
    summary.totalDriverClaim =
      summary.totalSpent + summary.totalBhatta + summary.totalHelper + summary.totalDriverCommission;
    summary.driverNetBalance = summary.totalDriverClaim - summary.totalReceivedInAdvance;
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
      .select(BUILTY_SELECT_FIELDS)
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
