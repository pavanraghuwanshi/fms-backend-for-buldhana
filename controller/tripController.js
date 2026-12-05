const mongoose = require("mongoose");
const Trip = require("../model/tripModel");
const Driver = require("../model/driverModel");
const Subtrip = require("../model/subTripModel");
const VehicleMaster = require("../model/maintenanceDevice.model");
const Builty = require("../model/builtyModel");
const WalletLedger = require("../model/WalletLedger");
const Device = require("../model/deviceModel");
const { unassignVehicleAndDriver, recordAssignment } = require("../utils/helperFunctions");
const { logAction } = require("../utils/logger");

exports.createTrip = async (req, res) => {
  try {
    if (req.user.role !== "user" && req.user.role !== "worker") {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const { loadingDate, unloadingDate, ...payload } = req.body;

    const crypto = require("crypto");
    const generatedTripId = `TRIP-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;

    const trip = new Trip({
      ...payload,
      tripId: generatedTripId,
      supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id,
    });

    if (loadingDate) {
      trip.loadingDate = loadingDate;
    }
    if (unloadingDate) {
      trip.unloadingDate = unloadingDate;
    }

    await trip.save();

    await Driver.findByIdAndUpdate(payload.driverId, {
      currentVehicle: payload.vehicleId,
      currentVehicleName: payload.vehicleName,
      currentTripId: trip._id,
      deviceId: payload.vehicleId,
      isAssigned: true,
    });
    if (payload.vehicleId) {
      await VehicleMaster.findByIdAndUpdate(payload.vehicleId, { isAssigned: true });
    }

    if (payload.vehicleId && payload.driverId) {
      await recordAssignment({
        vehicleId: payload.vehicleId,
        vehicleNumber: payload.vehicleName,
        driverId: payload.driverId,
        tripId: trip._id,
        builtyId: payload.builtyId || null,
        actionBy: req.user.id,
        actionByRole: req.user.role,
        reason: "Assigned via Trip creation",
      });
    }
    const initialDeposit = new WalletLedger({
      driverId: trip.driverId,
      supervisorId: trip.supervisorId,
      vehicleId: trip.vehicleId,
      type: "DEPOSIT",
      amount: trip.budgetAllocated || 0, // Positive for deposit
      balanceAfter: trip.budgetAllocated || 0, // First entry, so balance is the deposit
      tripId: trip._id,
      builtyId: trip.builtyId || null,
      actionBy: req.user.id,
      date: new Date()
    });
    await initialDeposit.save();

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'CREATE',
        module: 'Trip',
        recordId: trip._id,
        oldData: null,
        newData: trip && typeof trip.toObject === 'function' ? trip.toObject() : trip,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for createTrip:", logError);
    }

    return res.status(201).json(trip);
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'CREATE',
        module: 'Trip',
        recordId: null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) { }

    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }
};

const buildTripQuery = async (user, queryParams) => {
  const { role, id: userId } = user;
  const {
    supervisorId,
    status,
    search,
    fromDate,
    toDate,
    vehicle,
    vehicleName,
    tpNo,
    docNo,
    driverName,
    uniqueTripId,
  } = queryParams;

  let query = {};

  if (role === "superadmin") {
    if (supervisorId) query.supervisorId = supervisorId;
  } else if (role === "user" || role === "worker") {
    query.supervisorId = role === "worker" ? user.supervisor : userId;
  } else if (role === "driver") {
    query.driverId = userId;
  } else {
    return null;
  }

  if (status) {
    query.status = status;
  }

  const filters = [];

  if (uniqueTripId) {
    filters.push({ tripId: { $regex: uniqueTripId, $options: "i" } });
  }

  if (fromDate || toDate) {
    const dateFilter = {};
    if (fromDate) dateFilter.$gte = new Date(fromDate);
    if (toDate) {
      const endOfDay = new Date(toDate);
      endOfDay.setHours(23, 59, 59, 999);
      dateFilter.$lte = endOfDay;
    }
    filters.push({
      $or: [
        { createdAt: dateFilter },
        { date: dateFilter }
      ]
    });
  }

  const vehName = vehicle || vehicleName;
  if (vehName) {
    filters.push({ vehicleName: { $regex: vehName, $options: "i" } });
  }

  if (driverName) {
    const drivers = await Driver.find({
      name: { $regex: driverName, $options: "i" },
    }).select("_id");
    const driverIds = drivers.map((d) => d._id);
    filters.push({ driverId: { $in: driverIds } });
  }

  if (tpNo || docNo) {
    const builtyQuery = {};
    if (tpNo) builtyQuery.tpNo = { $regex: tpNo, $options: "i" };
    if (docNo) builtyQuery.docNo = { $regex: docNo, $options: "i" };

    const builties = await Builty.find(builtyQuery).select("_id");
    const builtyIds = builties.map((b) => b._id);

    // Check both builtyId and builtyIds here as well
    filters.push({
      $or: [
        { builtyId: { $in: builtyIds } },
        { builtyIds: { $in: builtyIds } }
      ]
    });
  }

  if (search) {
    const drivers = await Driver.find({
      name: { $regex: search, $options: "i" },
    }).select("_id");
    const driverIds = drivers.map((d) => d._id);

    const builties = await Builty.find({
      $or: [
        { tpNo: { $regex: search, $options: "i" } },
        { docNo: { $regex: search, $options: "i" } },
      ],
    }).select("_id");
    const builtyIds = builties.map((b) => b._id);

    filters.push({
      $or: [
        { tripId: { $regex: search, $options: "i" } }, // <--- Already searches tripId here
        { route: { $regex: search, $options: "i" } },
        { vehicleName: { $regex: search, $options: "i" } },
        { driverId: { $in: driverIds } },
        { builtyId: { $in: builtyIds } },
        { builtyIds: { $in: builtyIds } },
      ],
    });
  }

  if (filters.length > 0) {
    query.$and = filters;
  }

  return query;
};
exports.getAllTrips = async (req, res) => {
  try {
    const query = await buildTripQuery(req.user, req.query);

    if (!query) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }
    let trips = [];

    if (req.user.role === "superadmin") {
      trips = await Trip.find(query)
        .populate({
          path: "driverId",
          select: "name deviceId ",
          populate: {
            path: "deviceId",
            select: "vehicleNumber",
          },
        })
        .populate({
          path: "builtyId",
          select: "tpNo docNo consigneeName consignerName",
        })
        .sort({ createdAt: -1 });
    } else if (req.user.role === "user" || req.user.role === "worker") {
      trips = await Trip.find(query)
        .populate({
          path: "driverId",
          select: "name deviceId",
          populate: {
            path: "deviceId",
            select: "vehicleNumber",
          },
        })
        .populate({
          path: "builtyId",
          select: "tpNo docNo consigneeName consignerName",
        })
        .sort({ createdAt: -1 });
    } else if (req.user.role === "driver") {
      trips = await Trip.find(query)
        .populate({
          path: "driverId",
          select: "name deviceId",
          populate: {
            path: "deviceId",
            select: "vehicleNumber",
          },
        })
        .sort({ createdAt: -1 });
    } else {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const tripsWithBudget = await Promise.all(
      trips.map(async (trip) => {
        const subTrip = await Subtrip.findOne({ tripId: trip._id }).select(
          "budgetAllocated"
        );

        return {
          ...trip.toObject(),
          subTripBudgetAllocated: subTrip?.budgetAllocated || 0,
        };
      })
    );

    return res.status(200).json(tripsWithBudget);

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};
exports.updateTrip = async (req, res) => {
  try {
    if (!["user", "driver", "worker"].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const tripId = req.params.tripId;
    const oldTripSnapshot = await Trip.findById(tripId).lean();

    if (req.body.status === "completed") {
      const subtrips = await Subtrip.find({ tripId }).select("status").lean();

      if (subtrips.some((subtrip) => subtrip.status === "in-progress")) {
        return res.status(400).json({
          success: false,
          message: "Cannot complete trip: One or more subtrips are in-progress",
        });
      }
    }

    if (req.user.role === "user" || req.user.role === "worker") {
      const trip = await Trip.findOneAndUpdate(
        { _id: tripId, supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id },
        req.body,
        {
          new: true,
          runValidators: true,
        }
      );

      if (!trip) {
        return res.status(404).json({
          success: false,
          message: "Trip not found",
        });
      }

      if (trip.status === "cancelled") {
        // Delete all ledger entries related to this trip if cancelled
        await WalletLedger.deleteMany({ tripId: trip._id });
      } else {
        // Find and update the first DEPOSIT entry of this trip in the ledger
        const firstDepositEntry = await WalletLedger.findOne({ tripId: trip._id, type: "DEPOSIT" }).sort({ createdAt: 1 });
        if (firstDepositEntry) {
          firstDepositEntry.driverId = trip.driverId;
          firstDepositEntry.vehicleId = trip.vehicleId;
          firstDepositEntry.amount = trip.budgetAllocated || 0;
          firstDepositEntry.balanceAfter = trip.budgetAllocated || 0;
          firstDepositEntry.builtyId = trip.builtyId || null;
          firstDepositEntry.actionBy = req.user.id;
          await firstDepositEntry.save();
        } else {
          const initialDeposit = new WalletLedger({
            driverId: trip.driverId,
            supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id,
            vehicleId: trip.vehicleId,
            type: "DEPOSIT",
            amount: trip.budgetAllocated || 0,
            balanceAfter: trip.budgetAllocated || 0,
            tripId: trip._id,
            builtyId: trip.builtyId || null,
            actionBy: req.user.id,
            date: new Date()
          });
          await initialDeposit.save();
        }
      }

      if (req.body.vehicleId) {
        const vehicle = await VehicleMaster.findById(req.body.vehicleId).select(
          "vehicleNumber"
        );

        if (!vehicle) {
          return res.status(404).json({
            success: false,
            message: "Vehicle not found",
          });
        }

        await Driver.findByIdAndUpdate(trip.driverId, {
          currentVehicle: req.body.vehicleId,
          currentVehicleName: vehicle.vehicleNumber,
        });
      }

      if (req.body.driverId) {
        await Driver.findOneAndUpdate(
          { currentTripId: trip._id },
          {
            currentVehicle: null,
            currentVehicleName: null,
            currentTripId: null,
          }
        );

        const vehicle = req.body.vehicleId
          ? await VehicleMaster.findById(req.body.vehicleId).select(
            "vehicleNumber"
          )
          : null;

        await Driver.findByIdAndUpdate(req.body.driverId, {
          currentVehicle: req.body.vehicleId || null,
          currentVehicleName: vehicle ? vehicle.vehicleNumber : null,
          currentTripId: trip._id,
        });
      }

      if (trip.status === "completed" || trip.status === "cancelled") {
        await unassignVehicleAndDriver(trip.vehicleId, trip.driverId, {
          tripId: trip._id,
          actionBy: req.user.id,
          actionByRole: req.user.role,
          reason: `Trip updated to ${trip.status}`,
        });
      } else if (req.body.vehicleId || req.body.driverId) {
        const effectiveVehicleId = req.body.vehicleId || trip.vehicleId;
        const effectiveDriverId = req.body.driverId || trip.driverId;
        if (effectiveVehicleId && effectiveDriverId) {
          await recordAssignment({
            vehicleId: effectiveVehicleId,
            driverId: effectiveDriverId,
            tripId: trip._id,
            actionBy: req.user.id,
            actionByRole: req.user.role,
            reason: "Assigned via Trip update",
          });
        }
      }

      try {
        await logAction({
          userId: req.user?._id || req.user?.id,
          userType: req.user?.role || 'User',
          action: 'UPDATE',
          module: 'Trip',
          recordId: trip._id,
          oldData: oldTripSnapshot,
          newData: trip && typeof trip.toObject === 'function' ? trip.toObject() : trip,
          ipAddress: req.ip,
          userAgent: req.headers ? req.headers['user-agent'] : null,
          apiEndpoint: req.originalUrl,
          requestMethod: req.method,
          status: 'SUCCESS'
        });
      } catch (logError) {
        console.error("Audit log failed for updateTrip user:", logError);
      }

      return res.status(200).json({
        success: true,
        message: "Trip updated successfully",
        trip,
      });
    }

    if (req.user.role === "driver") {
      const trip = await Trip.findById(tripId).select(
        "status driverId vehicleId driverCheckIn"
      );

      if (!trip) {
        return res.status(404).json({
          success: false,
          message: "Trip not found",
        });
      }

      if (String(trip.driverId) !== String(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: "You are not assigned to this trip",
        });
      }

      if (trip.status !== "in-progress") {
        return res.status(400).json({
          success: false,
          message: `Trip is ${trip.status}, you can't change its status`,
        });
      }

      const updatedField = {};

      if (req.body.status === "completed") {
        updatedField.status = "completed";

        if (req.body.endOdometerReading === undefined) {
          return res.status(400).json({
            success: false,
            message: "endOdometerReading is required to complete trip",
          });
        }

        updatedField.endOdometerReading = Number(req.body.endOdometerReading);
      }

      if (req.body.unloadingDate !== undefined) {
        updatedField.unloadingDate = req.body.unloadingDate;
      }

      if (req.body.loadingDate !== undefined) {
        updatedField.loadingDate = req.body.loadingDate;
      }

      const updatedTrip = await Trip.findByIdAndUpdate(
        tripId,
        { $set: updatedField },
        {
          new: true,
          runValidators: true,
        }
      );

      if (!updatedTrip) {
        return res.status(404).json({
          success: false,
          message: "Trip not found",
        });
      }

      if (updatedTrip.status === "completed" || updatedTrip.status === "cancelled") {
        await unassignVehicleAndDriver(updatedTrip.vehicleId || trip.vehicleId, updatedTrip.driverId || trip.driverId, {
          tripId: updatedTrip._id,
          actionBy: req.user.id,
          actionByRole: req.user.role,
          reason: `Trip driver updated status to ${updatedTrip.status}`,
        });
      }

      try {
        await logAction({
          userId: req.user?._id || req.user?.id,
          userType: req.user?.role || 'Driver',
          action: 'UPDATE',
          module: 'Trip',
          recordId: updatedTrip._id,
          oldData: oldTripSnapshot,
          newData: updatedTrip && typeof updatedTrip.toObject === 'function' ? updatedTrip.toObject() : updatedTrip,
          ipAddress: req.ip,
          userAgent: req.headers ? req.headers['user-agent'] : null,
          apiEndpoint: req.originalUrl,
          requestMethod: req.method,
          status: 'SUCCESS'
        });
      } catch (logError) {
        console.error("Audit log failed for updateTrip driver:", logError);
      }

      return res.status(200).json({
        success: true,
        message: "Trip status updated successfully",
        trip: updatedTrip,
      });
    }
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'UPDATE',
        module: 'Trip',
        recordId: req.params?.tripId || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) { }

    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }
};

exports.completeTrip = async (req, res) => {
  try {
    if (!["user", "driver", "worker"].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const tripId = req.params.tripId;
    const { endOdometerReading, unloadingStartDate, unloadingEndDate } = req.body;

    if (unloadingStartDate === undefined || unloadingStartDate === "") {
      return res.status(400).json({
        success: false,
        message: "unloadingStartDate is required to complete trip",
      });
    }

    if (unloadingEndDate === undefined || unloadingEndDate === "") {
      return res.status(400).json({
        success: false,
        message: "unloadingEndDate is required to complete trip",
      });
    }

    const tripCheck = await Trip.findById(tripId).select("status driverId vehicleId supervisorId builtyId builtyIds");
    if (!tripCheck) {
      return res.status(404).json({
        success: false,
        message: "Trip not found",
      });
    }

    if (tripCheck.status === "completed") {
      return res.status(400).json({
        success: false,
        message: "Trip is already completed",
      });
    }

    if (tripCheck.status === "cancelled") {
      return res.status(400).json({
        success: false,
        message: "Trip is cancelled and cannot be completed",
      });
    }

    // Check associated builties status
    const builtyIdsToCheck = [];
    if (tripCheck.builtyId) {
      builtyIdsToCheck.push(tripCheck.builtyId);
    }
    if (tripCheck.builtyIds && tripCheck.builtyIds.length > 0) {
      builtyIdsToCheck.push(...tripCheck.builtyIds);
    }

    const uniqueBuiltyIds = [...new Set(builtyIdsToCheck.map(id => id.toString()))];
    if (uniqueBuiltyIds.length > 0) {
      const activeBuilties = await Builty.find({
        _id: { $in: uniqueBuiltyIds },
        status: { $nin: ["Completed", "Cancelled"] }
      }).select("status tpNo").lean();

      if (activeBuilties.length > 0) {
        const uncompletedTpNos = activeBuilties.map(b => b.tpNo || b._id).join(", ");
        return res.status(400).json({
          success: false,
          message: `Cannot complete trip: One or more associated builties are not completed (${uncompletedTpNos})`,
        });
      }
    }

    const subtrips = await Subtrip.find({ tripId }).select("status").lean();
    if (subtrips.some((subtrip) => subtrip.status === "in-progress")) {
      return res.status(400).json({
        success: false,
        message: "Cannot complete trip: One or more subtrips are in-progress",
      });
    }

    const oldTripSnapshot = tripCheck && typeof tripCheck.toObject === 'function' ? tripCheck.toObject() : tripCheck;
    let trip;

    if (req.user.role === "user" || req.user.role === "worker") {
      trip = await Trip.findOneAndUpdate(
        { _id: tripId, supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id },
        {
          $set: {
            status: "completed",
            unloadingStartDate: new Date(unloadingStartDate),
            unloadingEndDate: new Date(unloadingEndDate),
            ...(endOdometerReading !== undefined && { endOdometerReading: Number(endOdometerReading) }),
          },
        },
        {
          new: true,
          runValidators: true,
        }
      );

      if (!trip) {
        return res.status(404).json({
          success: false,
          message: "Trip not found",
        });
      }

      await unassignVehicleAndDriver(trip.vehicleId, trip.driverId, {
        tripId: trip._id,
        actionBy: req.user.id,
        actionByRole: req.user.role,
        reason: "Trip completed by supervisor",
      });

      try {
        await logAction({
          userId: req.user?._id || req.user?.id,
          userType: req.user?.role || 'User',
          action: 'COMPLETE',
          module: 'Trip',
          recordId: trip._id,
          oldData: oldTripSnapshot,
          newData: trip && typeof trip.toObject === 'function' ? trip.toObject() : trip,
          ipAddress: req.ip,
          userAgent: req.headers ? req.headers['user-agent'] : null,
          apiEndpoint: req.originalUrl,
          requestMethod: req.method,
          status: 'SUCCESS'
        });
      } catch (logError) {
        console.error("Audit log failed for completeTrip user:", logError);
      }

      return res.status(200).json({
        success: true,
        message: "Trip completed successfully",
        trip,
      });
    }

    if (req.user.role === "driver") {
      if (String(tripCheck.driverId) !== String(req.user.id)) {
        return res.status(403).json({
          success: false,
          message: "You are not assigned to this trip",
        });
      }

      if (endOdometerReading === undefined) {
        return res.status(400).json({
          success: false,
          message: "endOdometerReading is required to complete trip",
        });
      }

      const updatedTrip = await Trip.findByIdAndUpdate(
        tripId,
        {
          $set: {
            status: "completed",
            endOdometerReading: Number(endOdometerReading),
            unloadingStartDate: new Date(unloadingStartDate),
            unloadingEndDate: new Date(unloadingEndDate),
          },
        },
        {
          new: true,
          runValidators: true,
        }
      );

      if (!updatedTrip) {
        return res.status(404).json({
          success: false,
          message: "Trip not found",
        });
      }

      await unassignVehicleAndDriver(updatedTrip.vehicleId || tripCheck.vehicleId, updatedTrip.driverId || tripCheck.driverId, {
        tripId: updatedTrip._id || tripCheck._id,
        actionBy: req.user.id,
        actionByRole: req.user.role,
        reason: "Trip completed by driver",
      });

      try {
        await logAction({
          userId: req.user?._id || req.user?.id,
          userType: req.user?.role || 'Driver',
          action: 'COMPLETE',
          module: 'Trip',
          recordId: updatedTrip._id,
          oldData: oldTripSnapshot,
          newData: updatedTrip && typeof updatedTrip.toObject === 'function' ? updatedTrip.toObject() : updatedTrip,
          ipAddress: req.ip,
          userAgent: req.headers ? req.headers['user-agent'] : null,
          apiEndpoint: req.originalUrl,
          requestMethod: req.method,
          status: 'SUCCESS'
        });
      } catch (logError) {
        console.error("Audit log failed for completeTrip driver:", logError);
      }

      return res.status(200).json({
        success: true,
        message: "Trip completed successfully",
        trip: updatedTrip,
      });
    }
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'COMPLETE',
        module: 'Trip',
        recordId: req.params?.tripId || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) { }

    return res.status(400).json({
      success: false,
      message: error.message,
    });
  }
};

exports.deleteTrip = async (req, res) => {
  try {
    if (req.user.role !== "user" && req.user.role !== "worker") {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const trip = await Trip.findOneAndDelete({
      _id: req.params.tripId,
      supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id,
    });

    if (!trip) {
      return res.status(404).json({
        success: false,
        message: "Trip not found",
      });
    }

    const oldTripSnapshot = trip && typeof trip.toObject === 'function' ? trip.toObject() : trip;

    // Delete all ledger entries related to this trip
    await WalletLedger.deleteMany({ tripId: trip._id });

    await unassignVehicleAndDriver(trip.vehicleId, trip.driverId, {
      tripId: trip._id,
      actionBy: req.user.id,
      actionByRole: req.user.role,
      reason: "Trip deleted",
    });

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'DELETE',
        module: 'Trip',
        recordId: trip._id,
        oldData: oldTripSnapshot,
        newData: null,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for deleteTrip:", logError);
    }

    return res.status(200).json({
      success: true,
      message: "Trip deleted successfully",
    });
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'DELETE',
        module: 'Trip',
        recordId: req.params?.tripId || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) { }

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getTripByVehicleId = async (req, res) => {
  try {
    const vehicleId = req.params.id;

    const trip = await Trip.find({ vehicleId })
      .populate("driverId", "-_id name")
      .select("-vehicleId -supervisorId -__v");

    if (!trip.length) {
      return res.status(404).json({
        success: false,
        message: "Trip not found",
      });
    }

    return res.status(200).json(trip);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getTripByDriverId = async (req, res) => {
  try {
    const trips = await Trip.find({ driverId: req.params.id }).populate(
      "driverId",
      "name"
    ).sort({ createdAt: -1 });

    if (!trips.length) {
      return res.status(404).json({
        success: false,
        message: "No Trip found",
      });
    }

    return res.status(200).json(trips);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getTripAnalyticsByTripId = async (req, res) => {
  try {
    const [trips, subtrip] = await Promise.all([
      Trip.findById(req.params.id)
        .populate("driverId", "-_id name")
        .select("-__v -vehicleId -createdAt"),
      Subtrip.find({ tripId: req.params.id }).select("-__v -tripId"),
    ]);

    if (!trips) {
      return res.status(404).json({
        success: false,
        message: "No Trip found",
      });
    }

    return res.status(200).json({ trips, subtrip });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.tripCheckIn = async (req, res) => {
  try {
    if (req.user.role !== "driver") {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const { startOdometerReading } = req.body;

    if (startOdometerReading === undefined) {
      return res.status(400).json({
        success: false,
        message: "startOdometerReading is required",
      });
    }

    const driver = await Driver.findById(req.user.id).select(
      "currentTripId currentVehicle deviceId"
    );

    if (!driver) {
      return res.status(404).json({
        success: false,
        message: "Driver not found",
      });
    }

    if (!driver.currentTripId) {
      return res.status(400).json({
        success: false,
        message: "No trip assigned to this driver",
      });
    }

    if (!driver.deviceId) {
      console.log("Driver's current vehicle ID:", driver);
      return res.status(400).json({
        success: false,

        message: "No vehicle assigned to this driver",
      });
    }

    const trip = await Trip.findById(driver.currentTripId).select(
      "status driverCheckIn vehicleId driverId"
    );

    if (!trip) {
      return res.status(404).json({
        success: false,
        message: "Trip not found",
      });
    }

    if (String(trip.driverId) !== String(req.user.id)) {
      return res.status(403).json({
        success: false,
        message: "You are not assigned to this trip",
      });
    }

    if (trip.status !== "in-progress") {
      return res.status(400).json({
        success: false,
        message: `Trip is ${trip.status}, you can't check-in`,
      });
    }

    if (trip.driverCheckIn) {
      return res.status(400).json({
        success: false,
        message: "Driver already checked in for this trip",
      });
    }

    if (!trip.vehicleId) {
      return res.status(400).json({
        success: false,
        message: "No vehicle assigned to this trip",
      });
    }

    const oldTripSnapshot = trip && typeof trip.toObject === 'function' ? trip.toObject() : trip;

    trip.driverCheckIn = true;
    trip.startOdometerReading = Number(startOdometerReading);

    await trip.save();

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'Driver',
        action: 'CHECK_IN',
        module: 'Trip',
        recordId: trip._id,
        oldData: oldTripSnapshot,
        newData: trip && typeof trip.toObject === 'function' ? trip.toObject() : trip,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for tripCheckIn:", logError);
    }

    return res.status(200).json({
      success: true,
      message: "Driver checked in successfully",
      startOdometerReading: trip.startOdometerReading,
    });
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'CHECK_IN',
        module: 'Trip',
        recordId: null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message
      });
    } catch (logErr) { }

    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getDutySlipByTripId = async (req, res) => {
  try {
    const trip = await Trip.findById(req.params.id)
      .populate("driverId", "-_id name contactNumber")
      .populate("companyId")
      .select("-__v -createdAt -driverCheckIn -spentAmount")
      .lean();

    if (!trip) {
      return res.status(404).json({
        success: false,
        message: "Trip not found",
      });
    }

    if (trip.status !== "completed") {
      return res.status(400).json({
        success: false,
        message:
          "Trip is not completed yet. You can't generate slip until the trip is completed.",
      });
    }

    const mileage = await VehicleMaster.findById(trip.vehicleId)
      .select("average")
      .lean();

    if (mileage) trip.mileage = mileage.average;

    return res.status(200).json(trip);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};


const getPaginatedTrips = async (finalQuery, queryParams, isDriver = false) => {
  let { page = 1, limit = 10 } = queryParams;

  page = parseInt(page) || 1;
  limit = parseInt(limit) || 10;

  const totalItems = await Trip.countDocuments(finalQuery);
  let queryBuilder = Trip.find(finalQuery)
    .populate({
      path: "driverId",
      select: "name deviceId ",
      populate: {
        path: "deviceId",
        select: "vehicleNumber",
      },
    });

  if (!isDriver) {
    queryBuilder = queryBuilder.populate({
      path: "builtyId",
      select: "tpNo docNo consigneeName consignerName",
    });
  }

  const trips = await queryBuilder
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit);

  const tripsWithBudget = await Promise.all(
    trips.map(async (trip) => {
      const subTrip = await Subtrip.findOne({ tripId: trip._id }).select(
        "budgetAllocated"
      );

      return {
        ...trip.toObject(),
        subTripBudgetAllocated: subTrip?.budgetAllocated || 0,
      };
    })
  );

  return {
    msg: "Warehouses fetched successfully",
    page,
    limit,
    totalItems,
    totalPages: Math.ceil(totalItems / limit),
    data: tripsWithBudget,
  };
};

exports.getAllTripswithPegination = async (req, res) => {
  try {
    const query = await buildTripQuery(req.user, req.query);

    if (!query) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    query.status = { $ne: "cancelled" };

    if (req.query.driverIds) {
      const driverIds = String(req.query.driverIds).split(",").map((s) => s.trim()).filter(Boolean);
      if (driverIds.length > 0) {
        query.driverId = { $in: driverIds };
      }
    }

    if (req.query.vehicleNumbers) {
      const vehicleNumbers = String(req.query.vehicleNumbers).split(",").map((s) => s.trim()).filter(Boolean);
      if (vehicleNumbers.length > 0) {
        query.vehicleName = { $in: vehicleNumbers };
      }
    }

    let dateFilter = null;
    if (req.query.month) {
      const [y, m] = String(req.query.month).split("-").map(Number);
      if (y && m) {
        dateFilter = {
          $gte: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)),
          $lte: new Date(Date.UTC(y, m, 0, 23, 59, 59, 999)),
        };
      }
    } else if (req.query.startDate || req.query.endDate) {
      const dateCond = {};
      if (req.query.startDate) {
        dateCond.$gte = new Date(`${req.query.startDate}T00:00:00.000Z`);
      }
      if (req.query.endDate) {
        dateCond.$lte = new Date(`${req.query.endDate}T23:59:59.999Z`);
      }
      dateFilter = dateCond;
    }

    if (dateFilter) {
      const matchingBuiltys = await Builty.find({ date: dateFilter }).select("_id tripId").lean();
      const matchingBuiltyIds = matchingBuiltys.map((b) => b._id);
      const matchingTripIds = matchingBuiltys.map((b) => b.tripId).filter(Boolean);
      const dateOr = [{ date: dateFilter }];
      if (matchingTripIds.length > 0) {
        dateOr.push({ _id: { $in: matchingTripIds } });
      }
      if (matchingBuiltyIds.length > 0) {
        dateOr.push({ builtyId: { $in: matchingBuiltyIds } });
        dateOr.push({ builtyIds: { $in: matchingBuiltyIds } });
      }
      query.$and = query.$and || [];
      query.$and.push({ $or: dateOr });
    }

    const page = parseInt(req.query.page, 10) || 1;
    const limit = parseInt(req.query.limit, 10) || 10;
    const skip = (page - 1) * limit;

    const totalItems = await Trip.countDocuments(query);


    let trips = [];

    if (req.user.role === "superadmin") {
      trips = await Trip.find(query)
        .populate({
          path: "driverId",
          select: "name deviceId ",
          populate: {
            path: "deviceId",
            select: "vehicleNumber",
          },
        })
        .populate({
          path: "builtyId",
          select: "tpNo docNo consigneeName consignerName date",
        })
        .populate("builtyIds", "docNo tpNo pickupLocation destinationLocation date")
        .sort({ createdAt: -1 })
        .skip(skip)   // Applied pagination
        .limit(limit); // Applied pagination
    } else if (req.user.role === "user" || req.user.role === "worker") {
      trips = await Trip.find(query)
        .populate({
          path: "driverId",
          select: "name deviceId",
          populate: {
            path: "deviceId",
            select: "vehicleNumber",
          },
        })
        .populate({
          path: "builtyId",
          select: "tpNo docNo consigneeName consignerName date",
        })
        .populate("builtyIds", "docNo tpNo pickupLocation destinationLocation date")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit);
    } else if (req.user.role === "driver") {
      trips = await Trip.find(query)
        .populate({
          path: "driverId",
          select: "name deviceId",
          populate: {
            path: "deviceId",
            select: "vehicleNumber",
          },
        })
        .populate("builtyIds", "docNo tpNo pickupLocation destinationLocation")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit);
    } else {
      return res.status(403).json({
        success: false,
        message: "Unauthorized access",
      });
    }

    const tripsWithBudget = await Promise.all(
      trips.map(async (trip) => {
        const subTrip = await Subtrip.findOne({ tripId: trip._id }).select(
          "budgetAllocated"
        );

        const ledgerEntries = await WalletLedger.find({ tripId: trip._id }).lean();
        let deposite = 0;
        let withdraw = 0;
        for (const entry of ledgerEntries) {
          if (entry.type === "DEPOSIT") {
            deposite += entry.amount || 0;
          } else if (entry.type === "WITHDRAW") {
            withdraw += Math.abs(entry.amount || 0);
          }
        }
        const netBalance = deposite - withdraw;

        return {
          ...trip.toObject(),
          subTripBudgetAllocated: subTrip?.budgetAllocated || 0,
          deposite,
          withdraw,
          netBalance,
          docNo: trip.builtyIds?.[0]?.docNo || "N/A",
          tpNo: trip.builtyIds?.[0]?.tpNo || "N/A",
        };
      })
    );

    return res.status(200).json({
      msg: "Logs fetched successfully",
      page,
      limit,
      totalItems,
      totalPages: Math.ceil(totalItems / limit),
      data: tripsWithBudget
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
};

exports.getInProgressTrips = async (req, res) => {
  try {
    const query = await buildTripQuery(req.user, req.query);
    if (!query) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }

    query.status = "in-progress";
    query["builtyIds.0"] = { $exists: true };

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const skip = (page - 1) * limit;

    const [total, trips] = await Promise.all([
      Trip.countDocuments(query),
      Trip.find(query)
        .populate("driverId", "name")
        .populate("vehicleId", "vehicleNumber grossVehicleWeight") // <-- Uncommented and populating vehicle ID
        .populate({
          path: "builtyIds",
          select: "docNo tpNo transporterId commissionAgentId",
          populate: [
            // Populating nested references inside Builty (Adjust "name" to your actual schema fields)
            { path: "transporterId", select: "transporterName contactNumber" },
            { path: "commissionAgentId", select: "agentName contactNumber" }
          ]
        })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const formattedTrips = await Promise.all(
      trips.map(async (trip) => {
        const driverId = trip.driverId?._id || trip.driverId;
        const ledgerEntries = driverId ? await WalletLedger.find({ driverId }).lean() : [];
        let deposite = null;
        let withdraw = null;
        let netBalance = null;

        if (ledgerEntries.length > 0) {
          deposite = 0;
          withdraw = 0;
          for (const entry of ledgerEntries) {
            if (entry.type === "DEPOSIT") {
              deposite += entry.amount || 0;
            } else if (entry.type === "WITHDRAW") {
              withdraw += Math.abs(entry.amount || 0);
            }
          }
          netBalance = deposite - withdraw;
        }

        // Safely extract the first Builty
        const primaryBuilty = trip.builtyIds?.[0];

        // Format vehicle object
        const vehicleData = trip.vehicleId && typeof trip.vehicleId === "object" ? {
          _id: trip.vehicleId._id,
          vehicleNumber: trip.vehicleId.vehicleNumber || "N/A",
          grossVehicleWeight: trip.vehicleId.grossVehicleWeight || 0
        } : {
          _id: trip.vehicleId || null,
          vehicleNumber: "N/A",
          grossVehicleWeight: 0
        };
        // Format transporter object
        const transporterData = primaryBuilty?.transporterId ? {
          _id: primaryBuilty.transporterId._id,
          name: primaryBuilty.transporterId.transporterName || "N/A",
          contactNumber: primaryBuilty.transporterId.contactNumber || "N/A"
        } : null;

        // Format commission agent object
        const commissionAgentData = primaryBuilty?.commissionAgentId ? {
          _id: primaryBuilty.commissionAgentId._id,
          name: primaryBuilty.commissionAgentId.agentName || "N/A",
          contactNumber: primaryBuilty.commissionAgentId.contactNumber || "N/A"
        } : null;

        return {
          tripId: trip._id,
          uniqueTripId: trip.tripId,
          driverId: trip.driverId?._id || null,
          driverName: trip.driverId?.name || "N/A",

          // Formatted Vehicle Object
          vehicle: vehicleData,
          vehicleName: trip.vehicleName || "N/A",

          startLocation: trip.startLocation,
          endLocation: trip.endLocation,

          docNo: primaryBuilty?.docNo || "N/A",
          tpNo: primaryBuilty?.tpNo || "N/A",

          // Formatted Transporter and Commission Agent Objects
          transporter: transporterData,
          commissionAgent: commissionAgentData,

          status: trip.status,
          date: trip.date,
          deposite,
          withdraw,
          netBalance
        };
      })
    );;

    return res.status(200).json({
      message: "In-progress trips fetched successfully",
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      trips: formattedTrips,
    });
  } catch (error) {
    console.error("Error in getInProgressTrips:", error);
    return res.status(500).json({
      success: false,
      message: "An internal server error occurred.",
    });
  }
};

exports.getTripsForDropdown = async (req, res) => {
  try {
    const query = await buildTripQuery(req.user, req.query);
    if (!query) {
      return res.status(403).json({ success: false, message: "Unauthorized access" });
    }

    query.status = { $in: ["completed", "in-progress"] };

    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const skip = (page - 1) * limit;

    const [total, trips] = await Promise.all([
      Trip.countDocuments(query),
      Trip.find(query)
        .populate("driverId", "name") // Populates driver object to get .name and ._id
        .populate("builtyIds", "docNo tpNo")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    const formattedTrips = trips.map((trip) => ({
      tripId: trip._id, // Renamed _id to tripId
      driverId: trip.driverId?._id, // Included driverId
      driverName: trip.driverId?.name || "N/A", // Populated driver name
      vehicleName: trip.vehicleName,
      vehicleId: trip.vehicleId,
      startLocation: trip.startLocation, // Included startLocation
      endLocation: trip.endLocation,
      docNo: trip.builtyIds?.[0]?.docNo || "N/A",
      tpNo: trip.builtyIds?.[0]?.tpNo || "N/A",
      status: trip.status,
      date: trip.date
    }));

    return res.status(200).json({
      message: "Trips fetched successfully",
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
      trips: formattedTrips,
    });
  } catch (error) {
    console.error("Error in getTripsForDropdown:", error);
    return res.status(500).json({
      success: false,
      message: "An internal server error occurred.",
    });
  }
};

exports.getDriverLedgerHistory = async (req, res) => {
  try {
    const { driverId } = req.params;
    const { page = 1, limit = 10, search, type } = req.query;

    const pageNum = parseInt(page, 10) || 1;
    const limitNum = parseInt(limit, 10) || 10;
    const skipNum = (pageNum - 1) * limitNum;

    const mongoose = require("mongoose");

    // 1. Calculate overall financial summary for this driver
    const summary = await WalletLedger.aggregate([
      { $match: { driverId: new mongoose.Types.ObjectId(driverId) } },
      {
        $group: {
          _id: "$driverId",
          totalDeposits: {
            $sum: { $cond: [{ $eq: ["$type", "DEPOSIT"] }, "$amount", 0] }
          },
          totalWithdrawals: {
            $sum: { $cond: [{ $eq: ["$type", "WITHDRAW"] }, { $abs: "$amount" }, 0] }
          }
        }
      }
    ]);

    const deposite = summary[0]?.totalDeposits || 0;
    const withdraw = summary[0]?.totalWithdrawals || 0;
    const netBalance = deposite - withdraw;

    // 2. Fetch Paginated Ledger Entries with populated details
    const matchQuery = { driverId: new mongoose.Types.ObjectId(driverId) };
    if (type) matchQuery.type = type;

    const pipeline = [
      { $match: matchQuery },

      // Join Driver
      { $lookup: { from: "drivers", localField: "driverId", foreignField: "_id", as: "driver" } },
      { $unwind: { path: "$driver", preserveNullAndEmptyArrays: true } },

      // Join VehicleMaster
      { $lookup: { from: "vehiclemasters", localField: "vehicleId", foreignField: "_id", as: "vehicle" } },
      { $unwind: { path: "$vehicle", preserveNullAndEmptyArrays: true } },

      // Join Trip
      { $lookup: { from: "trips", localField: "tripId", foreignField: "_id", as: "trip" } },
      { $unwind: { path: "$trip", preserveNullAndEmptyArrays: true } },

      // Join Builty
      { $lookup: { from: "builtys", localField: "builtyId", foreignField: "_id", as: "builty" } },
      { $unwind: { path: "$builty", preserveNullAndEmptyArrays: true } },

      // Join Polymorphic Expenses
      {
        $lookup: {
          from: "vehicleexpenses",
          let: { eId: "$expenseId", eModel: "$expenseModel" },
          pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$_id", "$$eId"] }, { $eq: ["$$eModel", "Vehicleexpense"] }] } } }],
          as: "vehExp"
        }
      },
      {
        $lookup: {
          from: "driverexpenses",
          let: { eId: "$expenseId", eModel: "$expenseModel" },
          pipeline: [{ $match: { $expr: { $and: [{ $eq: ["$_id", "$$eId"] }, { $eq: ["$$eModel", "DriverExpense"] }] } } }],
          as: "drvExp"
        }
      },
      {
        $addFields: {
          expenseData: { $arrayElemAt: [{ $concatArrays: ["$vehExp", "$drvExp"] }, 0] }
        }
      },

      // Search Filter
      ...(search ? [{
        $match: {
          $or: [
            { "vehicle.vehicleNumber": { $regex: search, $options: "i" } },
            { "trip.vehicleName": { $regex: search, $options: "i" } },
            { "builty.tpNo": { $regex: search, $options: "i" } },
            { "builty.docNo": { $regex: search, $options: "i" } }
          ]
        }
      }] : []),

      // Final Projection
      {
        $project: {
          _id: 1,
          type: 1,
          amount: 1,
          balanceAfter: 1,
          date: 1,
          expenseModel: 1,
          createdAt: 1,
          driver: { _id: "$driver._id", name: "$driver.name" },
          vehicle: { _id: "$vehicle._id", vehicleNumber: "$vehicle.vehicleNumber" },
          trip: { _id: "$trip._id", vehicleName: "$trip.vehicleName", startLocation: "$trip.startLocation", endLocation: "$trip.endLocation" },
          builty: { _id: "$builty._id", tpNo: "$builty.tpNo", docNo: "$builty.docNo" },
          spentOn: {
            $cond: {
              if: { $eq: ["$expenseModel", "Vehicleexpense"] },
              then: "vehicle",
              else: {
                $cond: {
                  if: { $eq: ["$expenseModel", "DriverExpense"] },
                  then: "himself",
                  else: "N/A"
                }
              }
            }
          },
          expenseData: {
            $cond: { if: { $eq: ["$expenseData", null] }, then: "$$REMOVE", else: "$expenseData" }
          }
        }
      },
      { $sort: { date: -1, createdAt: -1 } }
    ];

    const [entries, totalResult] = await Promise.all([
      WalletLedger.aggregate([...pipeline, { $skip: skipNum }, { $limit: limitNum }]),
      WalletLedger.aggregate([...pipeline, { $count: "total" }])
    ]);

    const total = totalResult[0]?.total || 0;

    return res.status(200).json({
      message: "Driver ledger history fetched successfully",
      total,
      page: pageNum,
      limit: limitNum,
      totalPages: Math.ceil(total / limitNum),
      deposite,
      withdraw,
      netBalance,
      ledger: entries
    });

  } catch (error) {
    console.error("Error in getDriverLedgerHistory:", error);
    return res.status(500).json({
      success: false,
      message: "An internal server error occurred."
    });
  }
};

exports.updateTripOdometer = async (req, res) => {
  try {
    const tripId = req.query.tripId || req.params.tripId || req.body.tripId;

    if (!tripId) {
      return res.status(400).json({
        success: false,
        message: "Trip ID is required in query parameters (tripId)."
      });
    }

    const isObjectId = mongoose.Types.ObjectId.isValid(tripId);
    const tripQuery = isObjectId
      ? { $or: [{ _id: tripId }, { tripId }] }
      : { tripId };

    const trip = await Trip.findOne(tripQuery);
    if (!trip) {
      return res.status(404).json({
        success: false,
        message: "Trip not found."
      });
    }

    const rawStart = req.body["Start Odometer"] !== undefined ? req.body["Start Odometer"] : (req.body["start odometer"] !== undefined ? req.body["start odometer"] : (req.body.startOdometer !== undefined ? req.body.startOdometer : (req.body.startOdometerReading !== undefined ? req.body.startOdometerReading : (req.body.startodometer !== undefined ? req.body.startodometer : req.body.start))));
    const rawEnd = req.body["End Odometer"] !== undefined ? req.body["End Odometer"] : (req.body["end odometer"] !== undefined ? req.body["end odometer"] : (req.body.endOdometer !== undefined ? req.body.endOdometer : (req.body.endOdometerReading !== undefined ? req.body.endOdometerReading : (req.body.endodometer !== undefined ? req.body.endodometer : req.body.end))));

    if (rawStart === undefined && rawEnd === undefined) {
      return res.status(400).json({
        success: false,
        message: "At least one of startOdometer or endOdometer is required."
      });
    }

    const oldTripSnapshot = trip.toObject ? trip.toObject() : trip;

    const updateFields = {};

    if (rawStart !== undefined && rawStart !== null && rawStart !== "") {
      const parsedStart = Number(rawStart);
      if (isNaN(parsedStart) || parsedStart < 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid start odometer value."
        });
      }
      updateFields.startOdometerReading = parsedStart;
      updateFields.driverCheckIn = true;
    }

    if (rawEnd !== undefined && rawEnd !== null && rawEnd !== "") {
      const parsedEnd = Number(rawEnd);
      if (isNaN(parsedEnd) || parsedEnd < 0) {
        return res.status(400).json({
          success: false,
          message: "Invalid end odometer value."
        });
      }
      const effectiveStart = updateFields.startOdometerReading !== undefined ? updateFields.startOdometerReading : trip.startOdometerReading;
      if (effectiveStart !== undefined && effectiveStart !== null && parsedEnd < effectiveStart) {
        return res.status(400).json({
          success: false,
          message: `End odometer reading (${parsedEnd}) cannot be less than start odometer reading (${effectiveStart}).`
        });
      }
      updateFields.endOdometerReading = parsedEnd;
    }

    const updatedTrip = await Trip.findByIdAndUpdate(
      trip._id,
      { $set: updateFields },
      { new: true, runValidators: true }
    );

    // Also sync odometer readings to associated builtys if available
    const associatedBuiltyIds = [];
    if (updatedTrip.builtyId) associatedBuiltyIds.push(updatedTrip.builtyId);
    if (Array.isArray(updatedTrip.builtyIds)) associatedBuiltyIds.push(...updatedTrip.builtyIds);

    if (associatedBuiltyIds.length > 0) {
      if (updateFields.startOdometerReading !== undefined) {
        await Builty.findByIdAndUpdate(associatedBuiltyIds[0], {
          $set: { startOdometerReading: updateFields.startOdometerReading }
        });
      }
      if (updateFields.endOdometerReading !== undefined) {
        await Builty.findByIdAndUpdate(associatedBuiltyIds[associatedBuiltyIds.length - 1], {
          $set: { endOdometerReading: updateFields.endOdometerReading }
        });
      }
    }

    try {
      await logAction({
        userId: req.user?._id || req.user?.id || 'SYSTEM',
        userType: req.user?.role || 'User',
        action: 'UPDATE_ODOMETER',
        module: 'Trip',
        recordId: updatedTrip._id,
        oldData: oldTripSnapshot,
        newData: updatedTrip.toObject ? updatedTrip.toObject() : updatedTrip,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS'
      });
    } catch (logError) {
      console.error("Audit log failed for updateTripOdometer:", logError);
    }

    return res.status(200).json({
      success: true,
      message: "Trip odometer readings updated successfully",
      data: {
        _id: updatedTrip._id,
        tripId: updatedTrip.tripId,
        startOdometerReading: updatedTrip.startOdometerReading,
        endOdometerReading: updatedTrip.endOdometerReading
      }
    });
  } catch (error) {
    console.error("Error updating trip odometer:", error);
    return res.status(500).json({
      success: false,
      message: "An error occurred while updating trip odometer.",
      error: error.message
    });
  }
};