const mongoose = require('mongoose')
const Builty = require('../model/builtyModel')
const BuiltyCounter = require('../model/builtyCounterModel')
const VehicleMaster = require('../model/maintenanceDevice.model')
const Driver = require('../model/driverModel')
const CompanySettings = require('../model/companySettingsModel')
const WhatsAppMessageLog = require('../model/whatsappMessageLogModel')
const Device = require('../model/deviceModel')
const History = require('../model/credenceHistoryModel')

const extractFrontendBaseUrl = (req) => {
  if (req?.headers?.origin) return req.headers.origin
  if (req?.headers?.referer) {
    try {
      return new URL(req.headers.referer).origin
    } catch {
      // ignore invalid referer
    }
  }
  const envFrontend =
    process.env.FRONTEND_URL ||
    process.env.PUBLIC_FRONTEND_URL ||
    process.env.CLIENT_URL ||
    ''
  if (String(envFrontend).trim()) {
    return String(envFrontend).trim().replace(/\/+$/, '')
  }
  const host = req?.headers?.['x-forwarded-host'] || req?.get?.('host')
  if (host) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'https'
    return `${proto}://${host}`
  }
  return undefined
}
const {
  notifyVendor,
  notifyDriverBuiltyAssignment,
  notifySupervisorBuiltyCreatedByWorker,
  notifySupervisorBuiltyDispatched,
  notifySupervisorBuiltyCompleted,
  notifySupervisorBuiltyCancelled,
  checkSupervisorNotificationPermission,
} = require('../services/notificationService')
const {
  CONSIGNMENT_STAGES,
  sendConsignmentLifecycleNotification,
} = require('../services/whatsappService')
const { savePublicUpload } = require('../utils/publicUpload')
const { logAction } = require('../utils/logger')
const { recordAssignment } = require('../utils/helperFunctions')
const Trip = require('../model/tripModel')
const Location = require('../model/location')
const Vehicleexpense = require('../model/vehicleExpensesModel')
const VendorLog = require('../model/vendorLog')
const WalletLedger = require('../model/WalletLedger')
const {
  addLedgerEntryOnBuiltyAdd,
  withdrawFundsForVehicle,
  updateFirstLedgerDeposit,
  getLedgerSummaryByBuilty,
  getLedgerEntriesByBuilty,
} = require('./ledgerController')
const roleModelMap = {
  school: 'School',
  branch: 'Branch',
  branchGroup: 'BranchGroup',
}

const upsertBuiltyExpense = async ({ builty, trip, expenseType, amount, description }) => {
  // LOG: Check if amount exists
  if (amount === undefined) {
    console.log(`[SKIP] No withdrawal: amount is undefined for ${expenseType}`)
    return
  }

  const finalAmount = Number(amount || 0)

  const filter = {
    builtyId: builty._id,
    expenseType,
  }

  const oldExpense = await Vehicleexpense.findOne(filter)

  // LOG: Check for deletion/zero cases
  if (finalAmount <= 0) {
    if (oldExpense) {
      if (trip?._id) {
        await Trip.findByIdAndUpdate(trip._id, {
          $inc: { spentAmount: -Number(oldExpense.amount || 0) },
        })
      }
      await Vehicleexpense.deleteOne(filter)
      console.log(`[LOG] Expense deleted/zeroed out for ${expenseType}. No withdrawal made.`)
    } else {
      console.log(
        `[SKIP] No withdrawal: finalAmount is <= 0 and no old expense to delete for ${expenseType}`,
      )
    }
    return
  }

  if (oldExpense) {
    const diff = finalAmount - Number(oldExpense.amount || 0)

    await Vehicleexpense.findByIdAndUpdate(oldExpense._id, {
      $set: {
        amount: finalAmount,
        description,
        date: new Date(),
      },
    })

    if (trip?._id && diff !== 0) {
      await Trip.findByIdAndUpdate(trip._id, {
        $inc: { spentAmount: diff },
      })
    }

    // LOG: Check if amounts are actually different
    if (finalAmount !== Number(oldExpense.amount)) {
      await withdrawFundsForVehicle({
        driverId: builty.driverId,
        supervisorId: builty.supervisorId,
        vehicleId: builty.vehicleId,
        amount: finalAmount,
        tripId: trip?._id,
        builtyId: builty._id,
        actionBy: builty.createdBy,
        expenseId: oldExpense._id,
      })
      console.log(`[SUCCESS] Withdrawal triggered for UPDATE of ${expenseType}`)
    } else {
      console.log(
        `[SKIP] No withdrawal: new amount (${finalAmount}) matches old amount (${oldExpense.amount}) for ${expenseType}`,
      )
    }
    return
  }

  // FIX: Capture the created document so we have an ID
  const newExpense = await Vehicleexpense.create({
    driverId: builty.driverId || null,
    deviceId: builty.vehicleId || null,
    vehicleName: builty.vehicleNumber || '',
    amount: finalAmount,
    expenseType,
    date: new Date(),
    vendor: '',
    description,
    paymentMode: 'Cash',
    location: '',
    lat: '',
    long: '',
    builtyId: builty._id,
  })

  // LOG: Check for Trip ID
  if (trip?._id) {
    await Trip.findByIdAndUpdate(trip._id, {
      $inc: { spentAmount: finalAmount },
    })
    console.log('New Expense Created:', finalAmount)

    await withdrawFundsForVehicle({
      driverId: builty.driverId,
      supervisorId: builty.supervisorId,
      vehicleId: builty.vehicleId,
      amount: finalAmount,
      tripId: trip._id,
      builtyId: builty._id,
      actionBy: builty.createdBy,
      expenseId: newExpense._id,
    })
    console.log(`[SUCCESS] Withdrawal triggered for NEW creation of ${expenseType}`)
  } else {
    console.log(
      `[SKIP] No withdrawal: New expense created for ${expenseType}, but no trip ID found to link withdrawal.`,
    )
  }
}

const syncBuiltyAutoExpenses = async ({ builty, body, allowedTypes, trip }) => {
  const tripId = trip?._id || trip
  const tripObject = tripId ? { _id: tripId } : null

  if (allowedTypes.includes('loading')) {
    await upsertBuiltyExpense({
      builty,
      trip: tripObject,
      expenseType: 'Loading Charge',
      amount: body.loadingCharge !== undefined ? body.loadingCharge : builty.loadingCharge,
      description: 'Auto expense from builty loadingCharge',
    })

    await upsertBuiltyExpense({
      builty,
      trip: tripObject,
      expenseType: 'Load Kata Charge',
      amount: body.loadKataCharge !== undefined ? body.loadKataCharge : builty.loadKataCharge,
      description: 'Auto expense from builty loadKataCharge',
    })
  }

  if (allowedTypes.includes('unloading')) {
    await upsertBuiltyExpense({
      builty,
      trip: tripObject,
      expenseType: 'Unloading Charge',
      amount: body.unLoadingCharge !== undefined ? body.unLoadingCharge : builty.unLoadingCharge,
      description: 'Auto expense from builty unLoadingCharge',
    })

    await upsertBuiltyExpense({
      builty,
      trip: tripObject,
      expenseType: 'Unloading Kata Charge',
      amount:
        body.unLoadKataCharge !== undefined
          ? body.unLoadKataCharge
          : body.unloadingKataCharge !== undefined
            ? body.unloadingKataCharge
            : builty.unLoadKataCharge,
      description: 'Auto expense from builty unloadingKataCharge',
    })
  }
}

const applyHierarchy = (req, payload) => {
  const role = req.user.role
  const roleType = req.user.roleType

  if (role === 'user') {
    payload.supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
    payload.supervisorModel = roleModelMap[roleType]
  }

  if (role === 'worker') {
    payload.workerId = req.user.id
    payload.supervisorId = req.user.supervisor
    payload.supervisorModel = roleModelMap[roleType] || req.user.supervisorModel
  }

  return payload
}

const normalizeDriverAdvanceFields = (input = {}, existing = null) => {
  const toFiniteNumber = (val) => {
    if (val === undefined || val === null || val === '') return undefined
    const num = Number(val)
    return Number.isFinite(num) ? num : undefined
  }

  const rawType =
    input.driverAdvanceType !== undefined ? input.driverAdvanceType : existing?.driverAdvanceType
  const driverAdvanceType = rawType === 'party' ? 'party' : 'office'

  const amountFromVehicleExpense = toFiniteNumber(input.vehicleExpenseAmount)
  const amountFromSelectedField =
    driverAdvanceType === 'party'
      ? toFiniteNumber(input.partyAdvance)
      : toFiniteNumber(input.officeAdvance)
  const amountFromExisting = toFiniteNumber(existing?.vehicleExpenseAmount)

  const vehicleExpenseAmount =
    amountFromVehicleExpense ?? amountFromSelectedField ?? amountFromExisting ?? 0

  return {
    driverAdvanceType,
    vehicleExpenseAmount,
    officeAdvance: driverAdvanceType === 'office' ? vehicleExpenseAmount : 0,
    partyAdvance: driverAdvanceType === 'party' ? vehicleExpenseAmount : 0,
  }
}

exports.createBuilty = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    const payload = applyHierarchy(req, req.body)

    if (!payload.supervisorId) {
      return res.status(400).json({ message: 'supervisorId is required' })
    }

    if (!payload.supervisorModel) {
      return res.status(400).json({ message: 'supervisorModel is required' })
    }

    if (!payload.consignerName) {
      return res.status(400).json({ message: 'consignerName is required' })
    }

    if (!payload.consigneeName) {
      return res.status(400).json({ message: 'consigneeName is required' })
    }

    if (!payload.consignerId) {
      return res.status(400).json({ message: 'consignerId is required' })
    }

    if (!payload.consigneeId) {
      return res.status(400).json({ message: 'consigneeId is required' })
    }

    if (!payload.pickupLocationId) {
      return res.status(400).json({ message: 'pickupLocationId is required' })
    }

    if (!payload.destinationLocationId) {
      return res.status(400).json({ message: 'destinationLocationId is required' })
    }

    if (!payload.vehicleOwnership) {
      return res.status(400).json({ message: 'vehicleOwnership is required' })
    }

    if (!payload.bookingMode) {
      return res.status(400).json({ message: 'bookingMode is required' })
    }

    if (!payload.vehicleNumber && !payload.vehicleId) {
      return res.status(400).json({ message: 'vehicleNumber or vehicleId is required' })
    }
    // if (payload.vendorId && (payload.advanceMode === "fuel" || payload.advanceMode === "cash_fuel")) {
    //   return res.status(400).json({ message: "vendorId should not be provided" });
    // }

    if (!payload.products || payload.products.length === 0) {
      return res.status(400).json({ message: 'products are required' })
    }

    if (payload.vehicleId) {
      const vehicle = await VehicleMaster.findById(payload.vehicleId)

      if (!vehicle) {
        return res.status(404).json({ message: 'Vehicle not found' })
      }
      if (!payload.tripId) {
        if (vehicle.isAssigned) {
          return res.status(400).json({
            message: 'Vehicle is already assigned to another active builty',
          })
        }
      }
      payload.vehicleNumber = vehicle.vehicleNumber
      payload.grossVehicleWeight = vehicle.grossVehicleWeight
    }

    if (!payload.grossVehicleWeight) {
      return res.status(400).json({ message: 'grossVehicleWeight is required' })
    }

    if (payload.bookingMode === 'transporter' && !payload.transporterId) {
      return res.status(400).json({ message: 'transporterId is required' })
    }

    if (payload.bookingMode === 'commissionAgent' && !payload.commissionAgentId) {
      return res.status(400).json({ message: 'commissionAgentId is required' })
    }
    // if (payload.vendorId && (payload.advanceMode === "fuel" || payload.advanceMode === "cash_fuel")) {
    //   return res.status(400).json({ message: "vendorId should not be provided" });
    // }

    const counter = await BuiltyCounter.findOneAndUpdate(
      {
        supervisorId: payload.supervisorId,
        supervisorModel: payload.supervisorModel,
        builtyType: 'regular',
      },
      { $inc: { seq: 1 } },
      { new: true, upsert: true },
    )

    payload.tpNo = `TP-${String(counter.seq).padStart(4, '0')}`
    payload.vehicleNumber = payload.vehicleNumber.toUpperCase()
    payload.createdBy = req.user.id
    payload.createdByRole = req.user.role
    payload.status = 'Created'

    if (payload.bagWeight !== undefined && payload.bagWeight !== '') {
      payload.bagWeight = Number(payload.bagWeight)
    }

    if (payload.poch_bal !== undefined && payload.poch_bal !== '') {
      payload.poch_bal = payload.poch_bal === null ? null : Number(payload.poch_bal)
    }

    if (payload.fuel_amount !== undefined && payload.fuel_amount !== '') {
      payload.fuel_amount = payload.fuel_amount === null ? null : Number(payload.fuel_amount)
    }

    if (payload.tds !== undefined && payload.tds !== '') {
      payload.tds = Boolean(
        payload.tds === true || payload.tds === 'true' || payload.tds === 1 || payload.tds === '1',
      )
    }

    if (payload.driverBhatta !== undefined && payload.driverBhatta !== '') {
      payload.driverBhatta = payload.driverBhatta === null ? null : Number(payload.driverBhatta)
    }

    if (payload['ADVANCE BHADA PAYMENT MODE'] !== undefined) {
      payload.advanceBhadaPaymentMode = payload['ADVANCE BHADA PAYMENT MODE']
    }
    if (payload['RECEIVED BHADA PAYMENT MODE'] !== undefined) {
      payload.receivedBhadaPaymentMode = payload['RECEIVED BHADA PAYMENT MODE']
    }

    Object.assign(payload, normalizeDriverAdvanceFields(payload))

    const builty = await Builty.create(payload)

    let createdTrip = null

    if (payload.driverId && payload.vehicleId) {
      const pickupLocation = await Location.findById(payload.pickupLocationId)
        .select('name locationName')
        .lean()

      const destinationLocation = await Location.findById(payload.destinationLocationId)
        .select('name locationName')
        .lean()

      createdTrip = await linkBuiltyToTrip({ payload, builty, req })
      await Driver.findByIdAndUpdate(payload.driverId, {
        $set: {
          currentTripId: createdTrip._id,
        },
      })
    }

    await syncBuiltyAutoExpenses({
      builty,
      body: payload,
      allowedTypes: ['loading'],
      trip: createdTrip,
    })

    if (payload.vendorId) {
      await handleVendorAssignment({
        vendorId: payload.vendorId,
        builty,
        createdTrip,
        vehicleId: payload.vehicleId,
        driverId: payload.driverId,
        supervisorId: payload.supervisorId,
        description: payload.description,
      })

      const canNotifyVendor = await checkSupervisorNotificationPermission(
        payload.supervisorId,
        payload.supervisorModel,
        'vendor_builty_create_notification',
      )

      if (canNotifyVendor) {
        notifyVendor(payload.vendorId, builty).catch((err) => {
          console.error('Async notification background error:', err)
        })
      }
    }

    if (payload.vehicleId) {
      await VehicleMaster.findByIdAndUpdate(payload.vehicleId, {
        isAssigned: true,
      })
    }
    if (payload.driverId) {
      await Driver.findByIdAndUpdate(payload.driverId, {
        $set: {
          isAssigned: true,
          deviceId: payload.vehicleId || null,
        },
      })

      const canNotifyDriver = await checkSupervisorNotificationPermission(
        payload.supervisorId,
        payload.supervisorModel,
        'driver_trip_builty_notification',
      )

      if (canNotifyDriver) {
        notifyDriverBuiltyAssignment(payload.driverId, builty).catch((err) => {
          console.error('Async driver Builty notification error:', err)
        })
      }
    }

    if (payload.vehicleId && payload.driverId) {
      await recordAssignment({
        vehicleId: payload.vehicleId,
        vehicleNumber: payload.vehicleNumber,
        driverId: payload.driverId,
        tripId: createdTrip?._id || null,
        builtyId: builty._id,
        actionBy: req.user.id,
        actionByRole: req.user.role,
        reason: 'Assigned via Builty creation',
      })
    }

    if (req.user.role === 'worker') {
      notifySupervisorBuiltyCreatedByWorker(
        payload.supervisorId,
        payload.supervisorModel,
        builty,
        req.user.name || req.user.username || 'Worker',
      ).catch((err) => {
        console.error('Async worker builty notification error:', err)
      })
    }

    // WhatsApp Consignment Lifecycle: Stage 1 (Booking Created)
    ;(async () => {
      const assignedDriver = builty.driverId
        ? await Driver.findById(builty.driverId).select('name contactNumber')
        : null
      await sendConsignmentLifecycleNotification({
        stage: CONSIGNMENT_STAGES.BOOKING_CREATED,
        builty,
        driver: assignedDriver,
        extra: {
          frontendBaseUrl: extractFrontendBaseUrl(req),
        },
      })
    })().catch((err) => {
      console.error('Async WhatsApp createBuilty notification error:', err)
    })
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'CREATE',
        module: 'Builty',
        recordId: builty?._id || null,
        oldData: null,
        newData: builty && typeof builty.toObject === 'function' ? builty.toObject() : builty,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for create:', logError)
    }
    return res.status(201).json({
      message: 'Builty created successfully',
      builty,
      trip: createdTrip,
    })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'CREATE',
        module: 'Builty',
        recordId: null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}
    return res.status(500).json({
      message: 'Error creating builty',
      error: error.message,
    })
  }
}

const linkBuiltyToTrip = async ({ payload, builty, req }) => {
  try {
    let trip

    // Explicitly grab the dates from payload or req.body
    const explicitLoadingStartDate = payload.loadingStartDate || req.body.loadingStartDate
    const explicitLoadingEndDate = payload.loadingEndDate || req.body.loadingEndDate

    if (payload.tripId) {
      // UPDATE EXISTING TRIP
      trip = await Trip.findByIdAndUpdate(
        payload.tripId,
        {
          $addToSet: { builtyIds: builty._id },
          ...(explicitLoadingStartDate && { loadingStartDate: explicitLoadingStartDate }),
          ...(explicitLoadingEndDate && { loadingEndDate: explicitLoadingEndDate }),
        },
        { new: true },
      )

      if (!trip) {
        throw new Error(`Trip with ID ${payload.tripId} not found`)
      }
    } else {
      // CREATE NEW TRIP
      const pickup = await Location.findById(payload.pickupLocationId)
        .select('name locationName')
        .lean()
      const dest = await Location.findById(payload.destinationLocationId)
        .select('name locationName')
        .lean()

      const crypto = require('crypto')
      const generatedTripId = `TRIP-${crypto.randomBytes(4).toString('hex').toUpperCase()}`

      trip = await Trip.create({
        tripId: generatedTripId,
        driverId: payload.driverId,
        vehicleId: payload.vehicleId,
        vehicleName: payload.vehicleNumber,
        supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id,
        builtyIds: [builty._id],
        startLocation: pickup?.name || pickup?.locationName || payload.pickupLocationId.toString(),
        endLocation: dest?.name || dest?.locationName || payload.destinationLocationId.toString(),
        materialType: payload.products?.[0]?.productName || '',
        transportMode: 'transport',
        budgetAllocated: payload.vehicleExpenseAmount || 0,
        status: 'in-progress',
        // Properly populated here:
        loadingStartDate: explicitLoadingStartDate || null,
        loadingEndDate: explicitLoadingEndDate || null,
      })

      await Driver.findByIdAndUpdate(payload.driverId, { $set: { currentTripId: trip._id } })
    }

    // Handle Ledger Entry if expense amount is provided
    if (payload.vehicleExpenseAmount && Number(payload.vehicleExpenseAmount) > 0) {
      await addLedgerEntryOnBuiltyAdd({
        driverId: payload.driverId,
        supervisorId: payload.supervisorId,
        vehicleId: payload.vehicleId,
        type: 'DEPOSIT',
        amount: Number(payload.vehicleExpenseAmount),
        tripId: trip._id,
        builtyId: builty._id,
        actionBy: req.user.id,
      })
    }

    return trip
  } catch (error) {
    console.error('Error in linkBuiltyToTrip helper:', error)
    throw error
  }
}

exports.updateBuilty = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    const { id } = req.params

    const payload = applyHierarchy(req, req.body)

    const builty = await Builty.findById(id)

    if (!builty) {
      return res.status(404).json({ message: 'Builty not found' })
    }

    if (
      String(builty.supervisorId) !== String(payload.supervisorId) ||
      builty.supervisorModel !== payload.supervisorModel
    ) {
      return res.status(403).json({ message: 'Access denied for this builty' })
    }

    const oldBuiltySnapshot = builty.toObject()

    if (!payload.supervisorId) {
      return res.status(400).json({ message: 'supervisorId is required' })
    }

    if (!payload.supervisorModel) {
      return res.status(400).json({ message: 'supervisorModel is required' })
    }

    if (!payload.consignerName) {
      return res.status(400).json({ message: 'consignerName is required' })
    }

    if (!payload.consigneeName) {
      return res.status(400).json({ message: 'consigneeName is required' })
    }

    if (!payload.consignerId) {
      return res.status(400).json({ message: 'consignerId is required' })
    }

    if (!payload.consigneeId) {
      return res.status(400).json({ message: 'consigneeId is required' })
    }

    if (!payload.destinationLocationId) {
      return res.status(400).json({ message: 'destinationLocationId is required' })
    }

    if (!payload.pickupLocationId) {
      return res.status(400).json({ message: 'pickupLocationId is required' })
    }

    if (!payload.vehicleOwnership) {
      return res.status(400).json({ message: 'vehicleOwnership is required' })
    }

    if (!payload.bookingMode) {
      return res.status(400).json({ message: 'bookingMode is required' })
    }

    if (!payload.vehicleNumber && !payload.vehicleId) {
      return res.status(400).json({ message: 'vehicleNumber or vehicleId is required' })
    }

    if (payload.vehicleId) {
      const vehicle = await VehicleMaster.findById(payload.vehicleId).lean()

      if (!vehicle) {
        return res.status(404).json({ message: 'Vehicle not found' })
      }

      payload.vehicleNumber = vehicle.vehicleNumber
      payload.grossVehicleWeight = vehicle.grossVehicleWeight
    }

    if (!payload.grossVehicleWeight) {
      return res.status(400).json({ message: 'grossVehicleWeight is required' })
    }

    if (payload.bookingMode === 'transporter' && !payload.transporterId) {
      return res.status(400).json({ message: 'transporterId is required' })
    }

    if (payload.bookingMode === 'commissionAgent' && !payload.commissionAgentId) {
      return res.status(400).json({ message: 'commissionAgentId is required' })
    }

    if (payload.bookingMode === 'transporter') {
      payload.commissionAgentId = null
    }

    if (payload.bookingMode === 'commissionAgent') {
      payload.transporterId = null
    }

    if (payload.vehicleNumber) {
      payload.vehicleNumber = payload.vehicleNumber.toUpperCase()
    }

    if (payload.bagWeight !== undefined && payload.bagWeight !== '') {
      payload.bagWeight = Number(payload.bagWeight)
    }

    if (payload.transportRateAmount !== undefined && payload.transportRateAmount !== '') {
      payload.transportRateAmount = Number(payload.transportRateAmount)
    }

    if (payload.shortageDeductionRate !== undefined && payload.shortageDeductionRate !== '') {
      payload.shortageDeductionRate = Number(payload.shortageDeductionRate)
    }

    if (payload.advanceAmount !== undefined && payload.advanceAmount !== '') {
      payload.advanceAmount = Number(payload.advanceAmount)
    }

    if (payload.advanceDieselLiters !== undefined && payload.advanceDieselLiters !== '') {
      payload.advanceDieselLiters = Number(payload.advanceDieselLiters)
    }

    if (payload.permittedGVW !== undefined && payload.permittedGVW !== '') {
      payload.permittedGVW = Number(payload.permittedGVW)
    }

    if (payload.tareWeight !== undefined && payload.tareWeight !== '') {
      payload.tareWeight = Number(payload.tareWeight)
    }

    if (payload.grossWeight !== undefined && payload.grossWeight !== '') {
      payload.grossWeight = Number(payload.grossWeight)
    }

    if (payload.discountWeight !== undefined && payload.discountWeight !== '') {
      payload.discountWeight = Number(payload.discountWeight)
    }

    if (payload.loadingEmptyWeight !== undefined && payload.loadingEmptyWeight !== '') {
      payload.loadingEmptyWeight = Number(payload.loadingEmptyWeight)
    }

    if (payload.loadingLoadedWeight !== undefined && payload.loadingLoadedWeight !== '') {
      payload.loadingLoadedWeight = Number(payload.loadingLoadedWeight)
    }

    if (payload.loadingMaterialWeight !== undefined && payload.loadingMaterialWeight !== '') {
      payload.loadingMaterialWeight = Number(payload.loadingMaterialWeight)
    }

    if (payload.deliveryLoadedWeight !== undefined && payload.deliveryLoadedWeight !== '') {
      payload.deliveryLoadedWeight = Number(payload.deliveryLoadedWeight)
    }

    if (payload.deliveryEmptyWeight !== undefined && payload.deliveryEmptyWeight !== '') {
      payload.deliveryEmptyWeight = Number(payload.deliveryEmptyWeight)
    }

    if (payload.deliveryMaterialWeight !== undefined && payload.deliveryMaterialWeight !== '') {
      payload.deliveryMaterialWeight = Number(payload.deliveryMaterialWeight)
    }

    if (payload.totalBagWeight !== undefined && payload.totalBagWeight !== '') {
      payload.totalBagWeight = Number(payload.totalBagWeight)
    }

    if (payload.paymentCutAmount !== undefined && payload.paymentCutAmount !== '') {
      payload.paymentCutAmount = Number(payload.paymentCutAmount)
    }

    if (payload.startOdometerReading !== undefined && payload.startOdometerReading !== '') {
      payload.startOdometerReading = Number(payload.startOdometerReading)
    }

    if (payload.endOdometerReading !== undefined && payload.endOdometerReading !== '') {
      payload.endOdometerReading = Number(payload.endOdometerReading)
    }

    if (payload.weightPerBag !== undefined && payload.weightPerBag !== '') {
      payload.weightPerBag = Number(payload.weightPerBag)
    }

    if (payload.numberOfBags !== undefined && payload.numberOfBags !== '') {
      payload.numberOfBags = Number(payload.numberOfBags)
    }

    if (payload.netWeight !== undefined && payload.netWeight !== '') {
      payload.netWeight = Number(payload.netWeight)
    }

    if (payload.freightRate !== undefined && payload.freightRate !== '') {
      payload.freightRate = Number(payload.freightRate)
    }

    if (payload.fareAmount !== undefined && payload.fareAmount !== '') {
      payload.fareAmount = Number(payload.fareAmount)
    }

    if (payload.fareAmountAdvance !== undefined && payload.fareAmountAdvance !== '') {
      payload.fareAmountAdvance = Number(payload.fareAmountAdvance)
    }

    if (payload.loadKataCharge !== undefined && payload.loadKataCharge !== '') {
      payload.loadKataCharge = Number(payload.loadKataCharge)
    }

    if (payload.loadingCharge !== undefined && payload.loadingCharge !== '') {
      payload.loadingCharge = Number(payload.loadingCharge)
    }

    if (payload.grossVehicleWeight !== undefined && payload.grossVehicleWeight !== '') {
      payload.grossVehicleWeight = Number(payload.grossVehicleWeight)
    }

    if (
      payload.driverAdvanceType !== undefined ||
      payload.vehicleExpenseAmount !== undefined ||
      payload.officeAdvance !== undefined ||
      payload.partyAdvance !== undefined
    ) {
      Object.assign(payload, normalizeDriverAdvanceFields(payload, builty))
    }

    if (
      payload.driverCommissionPercentage !== undefined &&
      payload.driverCommissionPercentage !== ''
    ) {
      payload.driverCommissionPercentage = Number(payload.driverCommissionPercentage)
    }

    if (payload.driverCommissionAmount !== undefined && payload.driverCommissionAmount !== '') {
      payload.driverCommissionAmount = Number(payload.driverCommissionAmount)
    }

    if (payload.quantity !== undefined && payload.quantity !== '') {
      payload.quantity = Number(payload.quantity)
    }

    if (payload.poch_bal !== undefined && payload.poch_bal !== '') {
      payload.poch_bal = payload.poch_bal === null ? null : Number(payload.poch_bal)
    }

    if (payload.fuel_amount !== undefined && payload.fuel_amount !== '') {
      payload.fuel_amount = payload.fuel_amount === null ? null : Number(payload.fuel_amount)
    }

    if (payload.tds !== undefined && payload.tds !== '') {
      payload.tds = Boolean(
        payload.tds === true || payload.tds === 'true' || payload.tds === 1 || payload.tds === '1',
      )
    }

    if (payload.driverBhatta !== undefined && payload.driverBhatta !== '') {
      payload.driverBhatta = payload.driverBhatta === null ? null : Number(payload.driverBhatta)
    }

    if (payload['ADVANCE BHADA PAYMENT MODE'] !== undefined) {
      payload.advanceBhadaPaymentMode = payload['ADVANCE BHADA PAYMENT MODE']
    }
    if (payload['RECEIVED BHADA PAYMENT MODE'] !== undefined) {
      payload.receivedBhadaPaymentMode = payload['RECEIVED BHADA PAYMENT MODE']
    }

    if (payload.products && Array.isArray(payload.products)) {
      payload.products = payload.products.map((product) => {
        return {
          productName: product.productName,
          quantity:
            product.quantity !== undefined && product.quantity !== ''
              ? Number(product.quantity)
              : product.quantity,
          unit: product.unit,
          bagSize:
            product.bagSize !== undefined && product.bagSize !== ''
              ? Number(product.bagSize)
              : product.bagSize,
          totalBags:
            product.totalBags !== undefined && product.totalBags !== ''
              ? Number(product.totalBags)
              : product.totalBags,
          remarks: product.remarks,
        }
      })
    }

    delete payload.tpNo
    delete payload.createdBy
    delete payload.createdByRole

    const isDriverNewlyAssigned =
      payload.driverId && String(builty.driverId || '') !== String(payload.driverId)

    const updatedBuilty = await Builty.findByIdAndUpdate(id, payload, {
      new: true,
      runValidators: true,
    })
    const trip = await Trip.findOne({
      $or: [{ builtyIds: id }, { builtyId: id }],
      status: 'in-progress',
    })
    if (payload.vehicleExpenseAmount !== undefined) {
      const newAmount = Number(payload.vehicleExpenseAmount)

      // Check if the amount is actually different before updating
      const existingEntry = await WalletLedger.findOne({
        builtyId: id,
        type: 'DEPOSIT',
      }).sort({ createdAt: 1 })

      if (existingEntry && existingEntry.amount !== newAmount) {
        await updateFirstLedgerDeposit({
          builtyId: id,
          newAmount: newAmount,
          actionBy: req.user.id,
        })
      }
    }
    if (
      builty.vehicleId &&
      payload.vehicleId &&
      String(builty.vehicleId) !== String(payload.vehicleId)
    ) {
      await VehicleMaster.findByIdAndUpdate(builty.vehicleId, {
        isAssigned: false,
      })

      await VehicleMaster.findByIdAndUpdate(payload.vehicleId, {
        isAssigned: true,
      })
    }

    if (!builty.vehicleId && payload.vehicleId) {
      await VehicleMaster.findByIdAndUpdate(payload.vehicleId, {
        isAssigned: true,
      })
    }

    if (
      builty.driverId &&
      payload.driverId &&
      String(builty.driverId) !== String(payload.driverId)
    ) {
      await Driver.findByIdAndUpdate(builty.driverId, {
        $set: {
          isAssigned: false,
          deviceId: null,
          currentTripId: null,
        },
      })

      await Driver.findByIdAndUpdate(payload.driverId, {
        $set: {
          isAssigned: true,
          deviceId: payload.vehicleId,
        },
      })
    }

    if (!builty.driverId && payload.driverId) {
      await Driver.findByIdAndUpdate(payload.driverId, {
        $set: {
          isAssigned: true,
          deviceId: payload.vehicleId,
        },
      })
    }

    if (
      builty.driverId &&
      payload.driverId &&
      String(builty.driverId) === String(payload.driverId) &&
      payload.vehicleId &&
      String(builty.vehicleId) !== String(payload.vehicleId)
    ) {
      await Driver.findByIdAndUpdate(payload.driverId, {
        $set: {
          deviceId: payload.vehicleId,
        },
      })
    }

    let updatedTrip = null
    const assignedDriverId = payload.driverId || builty.driverId
    const assignedVehicleId = payload.vehicleId || builty.vehicleId

    if (assignedDriverId && assignedVehicleId) {
      const pickupLocation = await Location.findById(
        payload.pickupLocationId || builty.pickupLocationId,
      )
        .select('name locationName')
        .lean()

      const destinationLocation = await Location.findById(
        payload.destinationLocationId || builty.destinationLocationId,
      )
        .select('name locationName')
        .lean()

      const tripUpdateData = {
        driverId: assignedDriverId,
        vehicleId: assignedVehicleId,
        vehicleName: payload.vehicleNumber || builty.vehicleNumber,
        supervisorId: req.user.role === 'worker' ? req.user.supervisor : req.user.id,
        startLocation:
          pickupLocation?.name ||
          pickupLocation?.locationName ||
          (payload.pickupLocationId || builty.pickupLocationId)?.toString(),
        endLocation:
          destinationLocation?.name ||
          destinationLocation?.locationName ||
          (payload.destinationLocationId || builty.destinationLocationId)?.toString(),
        materialType: payload.products?.[0]?.productName || builty.products?.[0]?.productName || '',
        transportMode: 'transport',
        budgetAllocated:
          payload.vehicleExpenseAmount !== undefined
            ? payload.vehicleExpenseAmount
            : builty.vehicleExpenseAmount || 0,
      }

      if (payload.loadingStartDate) {
        tripUpdateData.loadingStartDate = payload.loadingStartDate
      }
      if (payload.loadingEndDate) {
        tripUpdateData.loadingEndDate = payload.loadingEndDate
      }
      if (payload.unloadingStartDate) {
        tripUpdateData.unloadingStartDate = payload.unloadingStartDate
      }
      if (payload.unloadingEndDate) {
        tripUpdateData.unloadingEndDate = payload.unloadingEndDate
      }

      const existingTrip =
        trip ||
        (await Trip.findOne({
          $or: [{ builtyIds: id }, { builtyId: id }],
          status: 'in-progress',
        })) ||
        (await Trip.findOne({
          $or: [{ builtyIds: id }, { builtyId: id }],
        }))

      if (existingTrip) {
        updatedTrip = await Trip.findByIdAndUpdate(
          existingTrip._id,
          {
            $set: tripUpdateData,
            $addToSet: { builtyIds: id },
          },
          {
            new: true,
          },
        )
      } else {
        updatedTrip = await linkBuiltyToTrip({
          payload: {
            ...payload,
            driverId: assignedDriverId,
            vehicleId: assignedVehicleId,
            vehicleNumber: payload.vehicleNumber || builty.vehicleNumber,
          },
          builty: updatedBuilty,
          req,
        })
      }

      if (updatedTrip && assignedDriverId) {
        await Driver.findByIdAndUpdate(assignedDriverId, {
          $set: {
            currentTripId: updatedTrip._id,
            deviceId: assignedVehicleId,
            isAssigned: true,
          },
        })
      }

      const vehicleChanged =
        payload.vehicleId && String(builty.vehicleId || '') !== String(payload.vehicleId)
      if ((isDriverNewlyAssigned || vehicleChanged) && assignedDriverId && assignedVehicleId) {
        await recordAssignment({
          vehicleId: assignedVehicleId,
          vehicleNumber: payload.vehicleNumber || builty.vehicleNumber,
          driverId: assignedDriverId,
          tripId: updatedTrip?._id || null,
          builtyId: id,
          actionBy: req.user.id,
          actionByRole: req.user.role,
          reason: 'Assigned via Builty update',
        })
      }
    }

    await syncBuiltyAutoExpenses({
      builty: updatedBuilty,
      body: payload, // Use the updated payload
      allowedTypes: ['loading', 'unloading'], // Sync all types
      trip: updatedTrip || trip,
    })

    const targetSupervisorId =
      updatedBuilty?.supervisorId || builty?.supervisorId || payload?.supervisorId
    const targetSupervisorModel =
      updatedBuilty?.supervisorModel || builty?.supervisorModel || payload?.supervisorModel
    const targetVendorId = updatedBuilty?.vendorId || builty?.vendorId || payload?.vendorId
    const targetDriverId = updatedBuilty
      ? updatedBuilty.driverId
      : payload?.driverId !== undefined
        ? payload.driverId
        : builty?.driverId

    if (targetVendorId) {
      if (payload.vendorId && String(builty.vendorId || '') !== String(payload.vendorId)) {
        await handleVendorAssignment({
          vendorId: payload.vendorId,
          builty: updatedBuilty,
          createdTrip: updatedTrip || trip,
          vehicleId: payload.vehicleId || updatedBuilty.vehicleId,
          driverId: payload.driverId || updatedBuilty.driverId,
          supervisorId: targetSupervisorId,
          description: payload.description || updatedBuilty.description,
        })
      }

      const canNotifyVendor = await checkSupervisorNotificationPermission(
        targetSupervisorId,
        targetSupervisorModel,
        'vendor_builty_create_notification',
      )

      if (canNotifyVendor) {
        notifyVendor(targetVendorId, updatedBuilty, true).catch((err) => {
          console.error('Async vendor Builty update notification error:', err)
        })
      }
    }

    if (targetDriverId) {
      const canNotifyDriver = await checkSupervisorNotificationPermission(
        targetSupervisorId,
        targetSupervisorModel,
        'driver_trip_builty_notification',
      )

      if (canNotifyDriver) {
        notifyDriverBuiltyAssignment(targetDriverId, updatedBuilty, true).catch((err) => {
          console.error('Async driver Builty update notification error:', err)
        })
      }
    }

    // WhatsApp Consignment Lifecycle: notify client when key Builty details are updated
    ;(async () => {
      const changedFields = []
      if (
        String(oldBuiltySnapshot?.vehicleNumber || '').toUpperCase() !==
        String(updatedBuilty?.vehicleNumber || '').toUpperCase()
      ) {
        changedFields.push('Vehicle No')
      }
      if (String(oldBuiltySnapshot?.driverId || '') !== String(updatedBuilty?.driverId || '')) {
        changedFields.push('Driver')
      }
      if (
        Number(oldBuiltySnapshot?.transportRateAmount || 0) !==
          Number(updatedBuilty?.transportRateAmount || 0) ||
        String(oldBuiltySnapshot?.transportRateType || '') !==
          String(updatedBuilty?.transportRateType || '') ||
        Number(oldBuiltySnapshot?.fareAmount || 0) !== Number(updatedBuilty?.fareAmount || 0)
      ) {
        changedFields.push('Rate / Bhada')
      }
      if (
        Number(oldBuiltySnapshot?.advanceAmount || 0) !==
        Number(updatedBuilty?.advanceAmount || 0)
      ) {
        changedFields.push('Advance')
      }
      if (
        Number(oldBuiltySnapshot?.grossWeight || 0) !== Number(updatedBuilty?.grossWeight || 0) ||
        Number(oldBuiltySnapshot?.tareWeight || 0) !== Number(updatedBuilty?.tareWeight || 0) ||
        Number(oldBuiltySnapshot?.loadingLoadedWeight || 0) !==
          Number(updatedBuilty?.loadingLoadedWeight || 0) ||
        Number(oldBuiltySnapshot?.loadingEmptyWeight || 0) !==
          Number(updatedBuilty?.loadingEmptyWeight || 0) ||
        Number(oldBuiltySnapshot?.loadingMaterialWeight || 0) !==
          Number(updatedBuilty?.loadingMaterialWeight || 0)
      ) {
        changedFields.push('Weight')
      }
      if (
        String(oldBuiltySnapshot?.pickupLocation || '') !==
          String(updatedBuilty?.pickupLocation || '') ||
        String(oldBuiltySnapshot?.destinationLocation || '') !==
          String(updatedBuilty?.destinationLocation || '')
      ) {
        changedFields.push('From / To')
      }
      if (
        JSON.stringify(oldBuiltySnapshot?.products || []) !==
        JSON.stringify(updatedBuilty?.products || [])
      ) {
        changedFields.push('Goods')
      }

      if (changedFields.length > 0) {
        const assignedDriver = targetDriverId
          ? await Driver.findById(targetDriverId).select('name contactNumber')
          : null
        await sendConsignmentLifecycleNotification({
          stage: CONSIGNMENT_STAGES.BOOKING_UPDATED,
          builty: updatedBuilty,
          driver: assignedDriver,
          extra: {
            changes: changedFields,
            frontendBaseUrl: extractFrontendBaseUrl(req),
          },
        })
      }
    })().catch((err) => {
      console.error('Async WhatsApp updateBuilty notification error:', err)
    })

    if (req.user.role === 'worker') {
      notifySupervisorBuiltyCreatedByWorker(
        targetSupervisorId,
        targetSupervisorModel,
        updatedBuilty,
        req.user.name || req.user.username || 'Worker',
        true,
      ).catch((err) => {
        console.error('Async worker builty update notification error:', err)
      })
    }
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user.role || 'User',
        action: 'UPDATE',
        module: 'Builty',
        recordId: id,
        oldData: builty.toObject(),
        newData: updatedBuilty.toObject(),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed, but update succeeded:', logError)
    }
    return res.status(200).json({
      message: 'Builty updated successfully',
      builty: updatedBuilty,
      trip: updatedTrip,
    })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'UPDATE',
        module: 'Builty',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}
    return res.status(500).json({
      message: 'Error updating builty',
      error: error.message,
    })
  }
}

exports.dispatchBuilty = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    if (typeof req.body?.data === 'string') {
      try {
        req.body = JSON.parse(req.body.data)
      } catch (parseErr) {
        return res.status(400).json({ message: 'Invalid dispatch payload format' })
      }
    }

    const {
      loadingEmptyWeight,
      loadingLoadedWeight,
      loadingMaterialWeight,
      advanceMode,
      advanceAmount,
      advanceDieselLiters,
      products,

      vehicleNumber,
      dispatchDate,
      startOdometerReading,
      transportRateType,
      bagType,
      weightPerBag,
      numberOfBags,
      tareWeight,
      tareWeightUnit,
      grossWeight,
      grossWeightUnit,
      netWeight,
      freightRate,
      freightRateUnit,
      fareAmount,
      fareAmountAdvance,
      loadKataCharge,
      loadingCharge,
      loadingStartDate,
      loadingEndDate,
      advanceBhadaPaymentMode,
      receivedBhadaPaymentMode,
      driverBhatta,
      driverAdvanceType,
      officeAdvance,
      partyAdvance,
      vehicleExpenseAmount,
    } = req.body

    if (loadingEmptyWeight === undefined || loadingLoadedWeight === undefined) {
      return res.status(400).json({
        message: 'loadingEmptyWeight and loadingLoadedWeight are required',
      })
    }

    if (!transportRateType) {
      return res.status(400).json({ message: 'transportRateType is required' })
    }

    if (!['fixed', 'per_ton', 'per_quintal'].includes(transportRateType)) {
      return res.status(400).json({ message: 'Invalid transportRateType' })
    }

    if (transportRateType !== 'fixed') {
      if (tareWeight === undefined || grossWeight === undefined) {
        return res.status(400).json({
          message: 'tareWeight and grossWeight are required when transportRateType is not fixed',
        })
      }
    }

    const builty = await Builty.findById(req.params.id)

    if (!builty) {
      return res.status(404).json({ message: 'Builty not found' })
    }
    const oldBuiltySnapshot = builty.toObject()

    // if (builty.status !== "Created") {
    //   return res.status(400).json({
    //     message: "Only created builty can be dispatched",
    //   });
    // }

    builty.loadingEmptyWeight = Number(loadingEmptyWeight)
    builty.loadingLoadedWeight = Number(loadingLoadedWeight)

    if (loadingMaterialWeight !== undefined) {
      builty.loadingMaterialWeight = Number(loadingMaterialWeight)
    }

    if (advanceMode !== undefined) {
      builty.advanceMode = advanceMode
    }

    if (advanceAmount !== undefined) {
      builty.advanceAmount = Number(advanceAmount)
    }

    if (advanceDieselLiters !== undefined) {
      builty.advanceDieselLiters = Number(advanceDieselLiters)
    }

    if (products !== undefined) {
      if (!Array.isArray(products) || products.length === 0) {
        return res.status(400).json({ message: 'products must be a non-empty array' })
      }

      builty.products = products
    }

    if (vehicleNumber !== undefined) builty.vehicleNumber = vehicleNumber
    if (dispatchDate !== undefined) builty.dispatchDate = dispatchDate
    if (startOdometerReading !== undefined) {
      builty.startOdometerReading = Number(startOdometerReading)
    }

    builty.transportRateType = transportRateType

    if (bagType !== undefined) builty.bagType = bagType
    if (weightPerBag !== undefined) builty.weightPerBag = Number(weightPerBag)
    if (numberOfBags !== undefined) builty.numberOfBags = Number(numberOfBags)

    if (tareWeight !== undefined) builty.tareWeight = Number(tareWeight)
    if (tareWeightUnit !== undefined) builty.tareWeightUnit = tareWeightUnit

    if (grossWeight !== undefined) builty.grossWeight = Number(grossWeight)
    if (grossWeightUnit !== undefined) builty.grossWeightUnit = grossWeightUnit

    if (netWeight !== undefined) builty.netWeight = Number(netWeight)
    if (freightRate !== undefined) builty.freightRate = Number(freightRate)
    if (freightRateUnit !== undefined) builty.freightRateUnit = freightRateUnit

    if (fareAmount !== undefined) builty.fareAmount = Number(fareAmount)
    if (fareAmountAdvance !== undefined) {
      builty.fareAmountAdvance = Number(fareAmountAdvance)
    }

    if (loadKataCharge !== undefined) {
      builty.loadKataCharge = Number(loadKataCharge)
    }

    if (loadingCharge !== undefined) {
      builty.loadingCharge = Number(loadingCharge)
    }

    if (loadingStartDate !== undefined) builty.loadingStartDate = loadingStartDate
    if (loadingEndDate !== undefined) builty.loadingEndDate = loadingEndDate

    const advBhadaMode = advanceBhadaPaymentMode || req.body['ADVANCE BHADA PAYMENT MODE']
    if (advBhadaMode !== undefined) builty.advanceBhadaPaymentMode = advBhadaMode

    const recBhadaMode = receivedBhadaPaymentMode || req.body['RECEIVED BHADA PAYMENT MODE']
    if (recBhadaMode !== undefined) builty.receivedBhadaPaymentMode = recBhadaMode

    if (driverBhatta !== undefined && driverBhatta !== '') {
      builty.driverBhatta = driverBhatta === null ? null : Number(driverBhatta)
    }

    const hasAdvanceFields =
      driverAdvanceType !== undefined ||
      vehicleExpenseAmount !== undefined ||
      officeAdvance !== undefined ||
      partyAdvance !== undefined

    if (hasAdvanceFields) {
      const normalizedAdvance = normalizeDriverAdvanceFields(
        { driverAdvanceType, vehicleExpenseAmount, officeAdvance, partyAdvance },
        builty,
      )
      builty.driverAdvanceType = normalizedAdvance.driverAdvanceType
      builty.vehicleExpenseAmount = normalizedAdvance.vehicleExpenseAmount
      builty.officeAdvance = normalizedAdvance.officeAdvance
      builty.partyAdvance = normalizedAdvance.partyAdvance
    }

    builty.status = 'Dispatched'

    const trip = await Trip.findOne({
      builtyIds: builty._id,
      status: 'in-progress',
    })

    if (trip) {
      await Trip.findByIdAndUpdate(
        trip._id,
        {
          $set: {
            driverCheckIn: true,
            startOdometerReading: Number(startOdometerReading),
            ...(loadingStartDate && { loadingStartDate }),
            ...(loadingEndDate && { loadingEndDate }),
          },
        },
        { new: true },
      )
    }

    const uploadedKataPauti = req.file
      ? savePublicUpload(req.file, req, 'builty/kata-pauti')
      : null
    if (uploadedKataPauti?.url) {
      builty.loadingKataPautiPath = uploadedKataPauti.relativePath
      builty.loadingKataPautiUrl = `${uploadedKataPauti.baseUrl}/api/kp/${builty._id}`
    }

    const updatedBuilty = await builty.save()

    if (['driver', 'worker'].includes(req.user.role)) {
      notifySupervisorBuiltyDispatched(
        builty.supervisorId,
        builty.supervisorModel,
        updatedBuilty,
        req.user.role,
        req.user.name || req.user.username || req.user.role,
      ).catch((err) => {
        console.error('Async supervisor dispatch notification error:', err)
      })
    }

    // WhatsApp Consignment Lifecycle: Stage 3 (Loading Completed) & Stage 4 (Dispatched)
    ;(async () => {
      const assignedDriver = updatedBuilty.driverId
        ? await Driver.findById(updatedBuilty.driverId).select('name contactNumber')
        : null
      await sendConsignmentLifecycleNotification({
        stage: CONSIGNMENT_STAGES.LOADING_COMPLETED,
        builty: updatedBuilty,
        driver: assignedDriver,
        extra: {
          frontendBaseUrl: extractFrontendBaseUrl(req),
          ...(updatedBuilty.loadingKataPautiUrl
            ? { kataPautiUrl: updatedBuilty.loadingKataPautiUrl }
            : {}),
        },
      })
      await sendConsignmentLifecycleNotification({
        stage: CONSIGNMENT_STAGES.DISPATCHED,
        builty: updatedBuilty,
        driver: assignedDriver,
        extra: {
          frontendBaseUrl: extractFrontendBaseUrl(req),
        },
      })
    })().catch((err) => {
      console.error('Async WhatsApp dispatchBuilty notification error:', err)
    })

    await syncBuiltyAutoExpenses({
      builty,
      body: req.body,
      allowedTypes: ['loading'],
      trip: trip,
    })
    //
    if (hasAdvanceFields) {
      const newAmount = Number(builty.vehicleExpenseAmount)
      const builtyId = req.params.id
      const tripId = trip ? trip._id : null

      const query = { builtyId, type: 'DEPOSIT' }
      if (tripId) query.tripId = tripId

      const existingEntry = await WalletLedger.findOne(query).sort({ createdAt: 1 })

      if (existingEntry) {
        if (existingEntry.amount !== newAmount) {
          await updateFirstLedgerDeposit({
            tripId: tripId,
            builtyId: builtyId,
            newAmount: newAmount,
            actionBy: req.user.id,
          })
        }
      }
    }

    // ... proceed to logAction and return response ...
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user.role || 'User',
        action: 'DISPATCH',
        module: 'Builty',
        recordId: builty._id,
        oldData: oldBuiltySnapshot,
        newData: updatedBuilty.toObject(),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for dispatch:', logError)
    }
    return res.status(200).json({
      message: 'Builty dispatched successfully',
      builty,
    })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'DISPATCH',
        module: 'Builty',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}
    return res.status(500).json({
      message: 'Error dispatching builty',
      error: error.message,
    })
  }
}

exports.completeBuilty = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    if (typeof req.body?.data === 'string') {
      try {
        req.body = JSON.parse(req.body.data)
      } catch (parseErr) {
        return res.status(400).json({ message: 'Invalid complete payload format' })
      }
    }

    const {
      deliveryLoadedWeight,
      deliveryEmptyWeight,
      deliveryStatus,
      paymentCutAmount,
      endOdometerReading,
      unLoadingCharge,
      unLoadKataCharge,
    } = req.body

    if (deliveryLoadedWeight === undefined || deliveryEmptyWeight === undefined) {
      return res.status(400).json({
        message: 'deliveryLoadedWeight and deliveryEmptyWeight are required',
      })
    }

    const builty = await Builty.findById(req.params.id)

    if (!builty) {
      return res.status(404).json({ message: 'Builty not found' })
    }

    if (builty.status !== 'Dispatched') {
      return res.status(400).json({
        message: 'Only dispatched builty can be completed',
      })
    }

    const deliveryMaterialWeight = Number(deliveryLoadedWeight) - Number(deliveryEmptyWeight)

    const loadingMaterialWeight = Number(builty.loadingMaterialWeight || 0)

    const weightDifference = loadingMaterialWeight - deliveryMaterialWeight

    const allowedDiscountWeight = Number(builty.discountWeight || 0)

    const isLessDelivered = weightDifference > allowedDiscountWeight

    if (isLessDelivered && deliveryStatus !== 'Less Delivered') {
      return res.status(400).json({
        message:
          'deliveryStatus must be Less Delivered because material delivered is less than allowed discount weight',
        loadingMaterialWeight,
        deliveryMaterialWeight,
        weightDifference,
        allowedDiscountWeight,
      })
    }
    const oldBuiltySnapshot = builty.toObject()
    builty.deliveryLoadedWeight = Number(deliveryLoadedWeight)
    builty.deliveryEmptyWeight = Number(deliveryEmptyWeight)
    builty.deliveryMaterialWeight = deliveryMaterialWeight
    builty.weightDifference = weightDifference

    builty.deliveryStatus = isLessDelivered ? 'Less Delivered' : 'Delivered'
    builty.paymentCutAmount = Number(paymentCutAmount || 0)
    builty.isLessDelivered = isLessDelivered
    builty.endOdometerReading = endOdometerReading
    builty.unLoadingCharge =
      unLoadingCharge !== undefined ? Number(unLoadingCharge) : builty.unLoadingCharge
    builty.unLoadKataCharge =
      unLoadKataCharge !== undefined ? Number(unLoadKataCharge) : builty.unLoadKataCharge

    builty.status = 'Completed'
    builty.completedAt = new Date()

    const trip = await Trip.findOne({
      $or: [{ builtyIds: builty._id }, { builtyId: builty._id }],
    })

    const uploadedUnloadingKataPauti = req.file
      ? savePublicUpload(req.file, req, 'builty/unloading-kata-pauti')
      : null
    if (uploadedUnloadingKataPauti?.url) {
      builty.unloadingKataPautiPath = uploadedUnloadingKataPauti.relativePath
      builty.unloadingKataPautiUrl = `${uploadedUnloadingKataPauti.baseUrl}/api/ukp/${builty._id}`
    }

    const updatedBuilty = await builty.save()

    if (['driver', 'worker'].includes(req.user.role)) {
      notifySupervisorBuiltyCompleted(
        builty.supervisorId,
        builty.supervisorModel,
        updatedBuilty,
        req.user.role,
        req.user.name || req.user.username || req.user.role,
      ).catch((err) => {
        console.error('Async supervisor complete notification error:', err)
      })
    }

    // WhatsApp Consignment Lifecycle: Stage 8 (Unloading Completed) & Stage 9 (Delivered)
    ;(async () => {
      const frontendBaseUrl = extractFrontendBaseUrl(req)
      const isFromWeb = req.body?.fromWeb === true || req.body?.fromWeb === 'true'
      await sendConsignmentLifecycleNotification({
        stage: CONSIGNMENT_STAGES.UNLOADING_COMPLETED,
        builty: updatedBuilty,
        extra: {
          frontendBaseUrl,
          ...(updatedBuilty.unloadingKataPautiUrl
            ? { kataPautiUrl: updatedBuilty.unloadingKataPautiUrl }
            : {}),
        },
      })
      const mobileInvoiceUrl =
        !isFromWeb && frontendBaseUrl
          ? `${frontendBaseUrl}/#/invoice/${updatedBuilty._id}`
          : undefined
      await sendConsignmentLifecycleNotification({
        stage: CONSIGNMENT_STAGES.DELIVERED,
        builty: updatedBuilty,
        extra: {
          frontendBaseUrl,
          ...(mobileInvoiceUrl ? { invoiceUrl: mobileInvoiceUrl } : {}),
        },
      })
    })().catch((err) => {
      console.error('Async WhatsApp completeBuilty notification error:', err)
    })

    await syncBuiltyAutoExpenses({
      builty,
      body: req.body,
      allowedTypes: ['unloading'],
      trip,
    })

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user.role || 'User',
        action: 'COMPLETE',
        module: 'Builty',
        recordId: builty._id,
        oldData: oldBuiltySnapshot,
        newData: updatedBuilty.toObject(),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for completion:', logError)
    }
    return res.status(200).json({
      message: 'Builty completed successfully',
      builty,
    })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'COMPLETE',
        module: 'Builty',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}
    return res.status(500).json({
      message: 'Error completing builty',
      error: error.message,
    })
  }
}

exports.cancelBuilty = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    const { cancelReason } = req.body

    const builty = await Builty.findById(req.params.id)

    if (!builty) {
      return res.status(404).json({ message: 'Builty not found' })
    }

    const oldBuiltySnapshot = builty.toObject()

    if (builty.status === 'Completed') {
      return res.status(400).json({
        message: 'Completed builty cannot be cancelled',
      })
    }

    builty.status = 'Cancelled'
    builty.cancelReason = cancelReason
    builty.cancelledAt = new Date()

    await builty.save()

    if (['driver', 'worker'].includes(req.user.role)) {
      notifySupervisorBuiltyCancelled(
        builty.supervisorId,
        builty.supervisorModel,
        builty,
        req.user.role,
        req.user.name || req.user.username || req.user.role,
      ).catch((err) => {
        console.error('Async supervisor cancel notification error:', err)
      })
    }

    await syncBuiltyAutoExpenses({
      builty,
      body: {
        loadingCharge: 0,
        loadKataCharge: 0,
      },
      allowedTypes: ['loading'],
    })

    const trip = await Trip.findOneAndUpdate(
      {
        builtyId: builty._id,
        status: 'in-progress',
      },
      {
        $set: {
          status: 'cancelled',
        },
      },
      {
        new: true,
      },
    )

    if (builty.vehicleId) {
      await VehicleMaster.findByIdAndUpdate(builty.vehicleId, {
        isAssigned: false,
      })
    }

    if (builty.driverId) {
      await Driver.findByIdAndUpdate(builty.driverId, {
        $set: {
          isAssigned: false,
          deviceId: null,
          currentTripId: null,
        },
      })
    }

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user.role || 'User',
        action: 'CANCEL',
        module: 'Builty',
        recordId: builty._id,
        oldData: oldBuiltySnapshot,
        newData: builty.toObject(),
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for cancel:', logError)
    }

    return res.status(200).json({
      message: 'Builty cancelled successfully',
      builty,
      trip,
    })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'CANCEL',
        module: 'Builty',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}
    return res.status(500).json({
      message: 'Error cancelling builty',
      error: error.message,
    })
  }
}

exports.getBuiltys = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    const {
      page = 1,
      limit = 10,
      search,
      status,
      supervisorId,
      supervisorModel,
      startDate,
      endDate,

      consignerId,
      consigneeId,
      vehicleId,
      transporterId,
      commissionAgentId,
      driverId,
      workerId,
      createdBy,

      bookingMode,
      vehicleOwnership,
      advanceMode,
    } = req.query

    const query = {}

    if (req.user.role === 'user' || req.user.role === 'worker') {
      query.supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
    } else if (req.user.role === 'worker') {
      query.supervisorId = req.user.supervisor
    } else if (req.user.role === 'driver') {
      query.driverId = req.user.id
    }

    if (supervisorModel) query.supervisorModel = supervisorModel
    if (status) query.status = status

    if (consignerId) query.consignerId = consignerId
    if (consigneeId) query.consigneeId = consigneeId
    if (vehicleId) query.vehicleId = vehicleId
    if (transporterId) query.transporterId = transporterId
    if (commissionAgentId) query.commissionAgentId = commissionAgentId
    if (driverId) query.driverId = driverId
    if (workerId) query.workerId = workerId
    if (createdBy) query.createdBy = createdBy

    if (bookingMode) query.bookingMode = bookingMode
    if (vehicleOwnership) query.vehicleOwnership = vehicleOwnership
    if (advanceMode) query.advanceMode = advanceMode

    if (startDate && endDate) {
      query.date = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999)),
      }
    }

    if (search) {
      query.$or = [
        { tpNo: { $regex: search, $options: 'i' } },
        { consignerName: { $regex: search, $options: 'i' } },
        { consigneeName: { $regex: search, $options: 'i' } },
        { vehicleNumber: { $regex: search, $options: 'i' } },
        { destinationLocation: { $regex: search, $options: 'i' } },
      ]
    }

    const builtys = await Builty.find(query)
      .populate('consignerId', 'name contactNumber contactPerson')
      .populate('consigneeId', 'name contactNumber contactPerson')
      .populate('vehicleId', 'vehicleNumber categoryId make grossVehicleWeight')
      .populate('transporterId', 'transporterName contactPerson contactNumber')
      .populate('commissionAgentId', 'name contactNumber contactPerson')
      .populate('driverId', 'name contactNumber')
      .populate('pickupLocationId', 'locationName latitude longitude')
      .populate('destinationLocationId', 'locationName latitude longitude')
      .populate('vendorId', 'vendorName contactPerson contactNumber')
      .populate('invoice')
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit))
      .lean()

    const total = await Builty.countDocuments(query)
    const builtysWithLedger = await Promise.all(
      builtys.map(async (builty) => {
        const summary = await getLedgerSummaryByBuilty(builty._id)
        const trip = await Trip.findOne({
          $or: [{ builtyId: builty._id }, { builtyIds: builty._id }],
        })
          .select('_id tripId loadingStartDate loadingEndDate')
          .lean()
        return {
          ...builty,
          ...summary,
          tripId: trip ? trip._id : null,
          uniqueTripId: trip ? trip.tripId || 'N/A' : null,
          loadingStartDate: trip ? trip.loadingStartDate || null : null,
          loadingEndDate: trip ? trip.loadingEndDate || null : null,
        }
      }),
    )
    return res.status(200).json({
      message: 'Builtys fetched successfully',
      total,
      page: Number(page),
      limit: Number(limit),
      builtys: builtysWithLedger,
    })
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching builtys',
      error: error.message,
    })
  }
}

const fetchDriverRunningTrip = async (driverId) => {
  const driverDoc = await Driver.findById(driverId).select('currentTripId').lean()
  if (driverDoc?.currentTripId) {
    const trip = await Trip.findById(driverDoc.currentTripId)
      .select('_id tripId builtyId builtyIds status loadingStartDate loadingEndDate')
      .lean()
    if (trip) return trip
  }
  return await Trip.findOne({ driverId, status: 'in-progress' })
    .sort({ createdAt: -1 })
    .select('_id tripId builtyId builtyIds status loadingStartDate loadingEndDate')
    .lean()
}

const buildDriverBuiltyQuery = async (queryParams, targetDriverId) => {
  const {
    search,
    status,
    startDate,
    endDate,
    consignerId,
    consigneeId,
    vehicleId,
    transporterId,
    commissionAgentId,
    workerId,
    createdBy,
    bookingMode,
    vehicleOwnership,
    advanceMode,
  } = queryParams

  const query = { driverId: targetDriverId }
  if (consignerId) query.consignerId = consignerId
  if (consigneeId) query.consigneeId = consigneeId
  if (vehicleId) query.vehicleId = vehicleId
  if (transporterId) query.transporterId = transporterId
  if (commissionAgentId) query.commissionAgentId = commissionAgentId
  if (workerId) query.workerId = workerId
  if (createdBy) query.createdBy = createdBy
  if (bookingMode) query.bookingMode = bookingMode
  if (vehicleOwnership) query.vehicleOwnership = vehicleOwnership
  if (advanceMode) query.advanceMode = advanceMode

  if (startDate && endDate) {
    query.date = {
      $gte: new Date(startDate),
      $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999)),
    }
  }

  if (search) {
    const searchRegex = { $regex: search, $options: 'i' }
    query.$or = [
      { tpNo: searchRegex },
      { consignerName: searchRegex },
      { consigneeName: searchRegex },
      { vehicleNumber: searchRegex },
      { destinationLocation: searchRegex },
    ]
  }

  let activeTrip = null
  if (status && status.toLowerCase() !== 'all') {
    query.status = { $regex: `^${status}$`, $options: 'i' }
  } else if (!status) {
    activeTrip = await fetchDriverRunningTrip(targetDriverId)
    let runningTripBuiltyIds = []
    if (activeTrip) {
      if (activeTrip.builtyId) runningTripBuiltyIds.push(activeTrip.builtyId.toString())
      if (Array.isArray(activeTrip.builtyIds)) {
        activeTrip.builtyIds.forEach((id) => id && runningTripBuiltyIds.push(id.toString()))
      }
    }

    if (runningTripBuiltyIds.length > 0) {
      query._id = { $in: runningTripBuiltyIds }
    }

    const dispatchedCount = await Builty.countDocuments({
      ...query,
      status: { $regex: '^Dispatched$', $options: 'i' },
    })

    query.status =
      dispatchedCount > 0
        ? { $regex: '^Dispatched$', $options: 'i' }
        : { $regex: '^Created$', $options: 'i' }
  }

  return { query, activeTrip }
}

const fetchPopulatedBuiltys = (query, page, limit) => {
  return Builty.find(query)
    .populate('consignerId', 'name contactNumber contactPerson')
    .populate('consigneeId', 'name contactNumber contactPerson')
    .populate('vehicleId', 'vehicleNumber categoryId make grossVehicleWeight')
    .populate('transporterId', 'transporterName contactPerson contactNumber')
    .populate('commissionAgentId', 'name contactNumber contactPerson')
    .populate('driverId', 'name contactNumber')
    .populate('pickupLocationId', 'locationName latitude longitude')
    .populate('destinationLocationId', 'locationName latitude longitude')
    .populate('vendorId', 'vendorName contactPerson contactNumber')
    .populate('invoice')
    .sort({ createdAt: -1 })
    .skip((page - 1) * limit)
    .limit(limit)
    .lean()
}

const enrichBuiltysWithTripAndLedger = async (builtys, activeTrip) => {
  if (!builtys || builtys.length === 0) return []
  const builtyIds = builtys.map((b) => b._id)
  const tripMap = new Map()

  if (activeTrip) {
    const activeTripInfo = {
      tripId: activeTrip._id,
      uniqueTripId: activeTrip.tripId || 'N/A',
      loadingStartDate: activeTrip.loadingStartDate || null,
      loadingEndDate: activeTrip.loadingEndDate || null,
    }
    if (activeTrip.builtyId) tripMap.set(activeTrip.builtyId.toString(), activeTripInfo)
    if (Array.isArray(activeTrip.builtyIds)) {
      activeTrip.builtyIds.forEach((id) => id && tripMap.set(id.toString(), activeTripInfo))
    }
  }

  const missingBuiltyIds = builtyIds.filter((id) => !tripMap.has(id.toString()))
  if (missingBuiltyIds.length > 0) {
    const extraTrips = await Trip.find({
      $or: [{ builtyId: { $in: missingBuiltyIds } }, { builtyIds: { $in: missingBuiltyIds } }],
    })
      .select('_id tripId loadingStartDate loadingEndDate builtyId builtyIds')
      .lean()

    extraTrips.forEach((t) => {
      const tripInfo = {
        tripId: t._id,
        uniqueTripId: t.tripId || 'N/A',
        loadingStartDate: t.loadingStartDate || null,
        loadingEndDate: t.loadingEndDate || null,
      }
      if (t.builtyId) tripMap.set(t.builtyId.toString(), tripInfo)
      if (Array.isArray(t.builtyIds)) {
        t.builtyIds.forEach((bId) => bId && tripMap.set(bId.toString(), tripInfo))
      }
    })
  }

  const ledgerSummaries = await Promise.all(builtys.map((b) => getLedgerSummaryByBuilty(b._id)))

  return builtys.map((builty, idx) => ({
    ...builty,
    ...(ledgerSummaries[idx] || {}),
    ...(tripMap.get(builty._id.toString()) || {
      tripId: null,
      uniqueTripId: null,
      loadingStartDate: null,
      loadingEndDate: null,
    }),
  }))
}

exports.getDriverBuiltys = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    const targetDriverId = req.user.role === 'driver' ? req.user.id : req.query.driverId || null
    if (!targetDriverId) {
      return res.status(400).json({ success: false, message: 'driverId is required' })
    }

    const { query, activeTrip } = await buildDriverBuiltyQuery(req.query, targetDriverId)
    const pageNum = Math.max(1, Number(req.query.page || 1))
    const limitNum = Math.max(1, Number(req.query.limit || 10))

    const [builtys, total] = await Promise.all([
      fetchPopulatedBuiltys(query, pageNum, limitNum),
      Builty.countDocuments(query),
    ])

    const builtysWithLedger = await enrichBuiltysWithTripAndLedger(builtys, activeTrip)

    return res.status(200).json({
      success: true,
      message: 'Driver builtys fetched successfully',
      total,
      page: pageNum,
      limit: limitNum,
      builtys: builtysWithLedger,
    })
  } catch (error) {
    console.error('Error fetching driver builtys:', error)
    return res.status(500).json({
      success: false,
      message: 'Error fetching driver builtys',
      error: error.message,
    })
  }
}

exports.getBuiltyById = async (req, res) => {
  try {
    const builty = await Builty.findById(req.params.id)
      .populate('vehicleId', 'vehicleNumber categoryId make grossVehicleWeight')
      .populate('transporterId', 'transporterName contactPerson contactNumber')
      .populate('commissionAgentId', 'name contactNumber contactPerson')
      .populate('consignerId', 'name contactNumber contactPerson')
      .populate('consigneeId', 'name contactNumber contactPerson')
      .populate('driverId', 'name contactNumber')
      .populate('pickupLocationId', 'locationName latitude longitude')
      .populate('destinationLocationId', 'locationName latitude longitude')
      .populate('vendorId', 'vendorName contactPerson contactNumber')
      .lean()

    if (!builty) {
      return res.status(404).json({ message: 'Builty not found' })
    }

    const trip = await Trip.findOne({
      $or: [{ builtyId: builty._id }, { builtyIds: builty._id }],
    })
      .select('_id tripId')
      .lean()

    return res.status(200).json({
      message: 'Builty fetched successfully',
      builty: {
        ...builty,
        tripId: trip ? trip._id : null,
        uniqueTripId: trip ? trip.tripId || 'N/A' : null,
      },
    })
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching builty',
      error: error.message,
    })
  }
}

const handleVendorAssignment = async ({
  vendorId,
  builty,
  createdTrip,
  vehicleId,
  driverId,
  supervisorId,
  description,
}) => {
  try {
    await VendorLog.create({
      vendorId,
      builtyId: builty._id,
      tripId: createdTrip ? createdTrip._id : null,
      vehicleId: vehicleId || null,
      driverId: driverId || null,
      supervisorId,
      description: description || '',
      createdBy: 'supervisor',
      vendorAction: 'Pending',
    })
  } catch (err) {
    console.error('Error creating vendor log entry:', err)
  }
}

exports.getMiniBuiltysRollWise = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }
    const { page = 1, limit = 10, search } = req.query
    const query = {}

    if (req.user.role === 'user' || req.user.role === 'worker') {
      query.supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
    } else if (req.user.role === 'worker') {
      query.supervisorId = req.user.supervisor
    } else if (req.user.role === 'driver') {
      query.driverId = req.user.id
    }

    if (search && search.trim()) {
      const searchRegex = { $regex: search.trim(), $options: 'i' }

      const [matchingDrivers, matchingVehicles] = await Promise.all([
        Driver.find({ name: searchRegex }).select('_id').lean(),
        VehicleMaster.find({
          $or: [{ vehicleNumber: searchRegex }, { make: searchRegex }],
        })
          .select('_id')
          .lean(),
      ])

      const matchingDriverIds = matchingDrivers.map((d) => d._id)
      const matchingVehicleIds = matchingVehicles.map((v) => v._id)

      const searchConditions = [
        { tpNo: searchRegex },
        { docNo: searchRegex },
        { vehicleNumber: searchRegex },
      ]

      if (matchingDriverIds.length > 0) {
        searchConditions.push({ driverId: { $in: matchingDriverIds } })
      }

      if (matchingVehicleIds.length > 0) {
        searchConditions.push({ vehicleId: { $in: matchingVehicleIds } })
      }

      query.$or = searchConditions
    }

    const builtys = await Builty.find(query)
      .select('tpNo docNo driverId vehicleId vehicleNumber status')
      .populate('driverId', 'name')
      .sort({ createdAt: -1 })
      .skip((Number(page) - 1) * Number(limit))
      .limit(Number(limit))
      .lean()

    const total = await Builty.countDocuments(query)

    return res.status(200).json({
      message: 'tp list fetched successfully',
      page: Number(page),
      limit: Number(limit),
      totalItems: total,
      totalPages: Math.ceil(total / Number(limit)),
      builtys,
    })
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching builtys',
      error: error.message,
    })
  }
}
exports.getLedgerBuiltyById = async (req, res) => {
  try {
    const { id } = req.params
    const { page = 1, limit = 10, search, type } = req.query

    // Run Financial Summary & Ledger Pagination in parallel
    const [summary, ledgerData] = await Promise.all([
      getLedgerSummaryByBuilty(id),
      getLedgerEntriesByBuilty(id, { page, limit, search, type }),
    ])

    // Return in the specific format requested
    return res.status(200).json({
      message: 'Ledger entries fetched successfully',
      total: ledgerData.total,
      page: Number(page),
      limit: Number(limit),
      totalPages: ledgerData.totalPages,
      ...summary, // Flattens deposite, withdraw, netBalance into the root
      ledger: ledgerData.entries,
    })
  } catch (error) {
    console.error(`[Controller Error] getLedgerBuiltyById: ${error.message}`)
    return res.status(500).json({
      success: false,
      message: 'Internal server error',
    })
  }
}

exports.getBuiltysByTripId = async (req, res) => {
  try {
    if (!['superadmin', 'user', 'worker', 'driver'].includes(req.user.role)) {
      return res.status(403).json({ message: 'Access denied' })
    }

    const { tripId } = req.params
    if (!tripId) {
      return res.status(400).json({ message: 'Trip ID is required' })
    }

    const trip = await Trip.findById(tripId)
      .select(
        'tripId vehicleId builtyId builtyIds startOdometerReading endOdometerReading loadingStartDate loadingEndDate unloadingStartDate unloadingEndDate createdAt',
      )
      .lean()

    if (!trip) {
      return res.status(404).json({ message: 'Trip not found' })
    }

    const extendedDetails = await getExtendedTripDetails(trip, Builty)

    const builtyIds = new Set()
    if (trip.builtyId) builtyIds.add(trip.builtyId.toString())
    if (Array.isArray(trip.builtyIds)) {
      trip.builtyIds.forEach((id) => {
        if (id) builtyIds.add(id.toString())
      })
    }

    const uniqueBuiltyIds = Array.from(builtyIds)

    const {
      search,
      status,
      supervisorId,
      supervisorModel,
      startDate,
      endDate,
      consignerId,
      consigneeId,
      vehicleId,
      transporterId,
      commissionAgentId,
      driverId,
      workerId,
      createdBy,
      bookingMode,
      vehicleOwnership,
      advanceMode,
    } = req.query

    const query = { _id: { $in: uniqueBuiltyIds } }

    if (req.user.role === 'user' || req.user.role === 'worker') {
      query.supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
    } else if (req.user.role === 'worker') {
      query.supervisorId = req.user.supervisor
    } else if (req.user.role === 'driver') {
      query.driverId = req.user.id
    }

    if (supervisorModel) query.supervisorModel = supervisorModel
    if (status) query.status = status

    if (consignerId) query.consignerId = consignerId
    if (consigneeId) query.consigneeId = consigneeId
    if (vehicleId) query.vehicleId = vehicleId
    if (transporterId) query.transporterId = transporterId
    if (commissionAgentId) query.commissionAgentId = commissionAgentId
    if (driverId) query.driverId = driverId
    if (workerId) query.workerId = workerId
    if (createdBy) query.createdBy = createdBy

    if (bookingMode) query.bookingMode = bookingMode
    if (vehicleOwnership) query.vehicleOwnership = vehicleOwnership
    if (advanceMode) query.advanceMode = advanceMode

    if (startDate && endDate) {
      query.date = {
        $gte: new Date(startDate),
        $lte: new Date(new Date(endDate).setHours(23, 59, 59, 999)),
      }
    }

    if (search) {
      query.$or = [
        { tpNo: { $regex: search, $options: 'i' } },
        { consignerName: { $regex: search, $options: 'i' } },
        { consigneeName: { $regex: search, $options: 'i' } },
        { vehicleNumber: { $regex: search, $options: 'i' } },
        { destinationLocation: { $regex: search, $options: 'i' } },
      ]
    }

    const [total, builtys] = await Promise.all([
      Builty.countDocuments(query),
      Builty.find(query)
        .select(
          '-createdAt -updatedAt -__v -createdByRole -createdBy -consigneeId -supervisorModel -consignerId -vendorId -vehicleId -pickupLocationId -destinationLocationId -supervisorId -permittedGVW -vendorType -description -vehicleOwnership',
        )
        .populate('transporterId', 'transporterName contactPerson contactNumber')
        .populate('commissionAgentId', 'name contactNumber contactPerson')
        .populate('driverId', 'name contactNumber')
        .populate('invoice', 'totalAmount paidAmount pendingAmount paymentStatus')
        .lean(),
    ])

    const builtysWithLedger = await Promise.all(
      builtys.map(async (builty) => {
        const [summary, ledgerData] = await Promise.all([
          getLedgerSummaryByBuilty(builty._id),
          getLedgerEntriesByBuilty(builty._id),
        ])
        return {
          ...builty,
          ...summary,
          ledger: ledgerData.entries,
        }
      }),
    )

    return res.status(200).json({
      message: 'Builtys fetched successfully',
      tripDetails: {
        tripId: trip.tripId,
        loadingStartDate: trip.loadingStartDate,
        loadingEndDate: trip.loadingEndDate,
        unloadingStartDate: trip.unloadingStartDate,
        unloadingEndDate: trip.unloadingEndDate,
        startOdometerReading: extendedDetails.startOdometerReading,
        endOdometerReading: extendedDetails.endOdometerReading,
        nextTripFuel: extendedDetails.nextTripFuel,
        totalBhattaDays: extendedDetails.totalBhattaDays,
        currentBhattaDays: extendedDetails.currentBhattaDays,
      },
      total,
      builtys: builtysWithLedger,
    })
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching builtys for trip',
      error: error.message,
    })
  }
}

async function getExtendedTripDetails(trip, Builty) {
  let nextTripInfo = {
    message: 'No next trip found for this vehicle',
    nextTripId: null,
    firstBuiltyId: null,
    fuel: 0,
  }

  if (trip.vehicleId) {
    const nextTrip = await Trip.findOne({
      vehicleId: trip.vehicleId,
      _id: { $ne: trip._id },
      createdAt: { $gt: trip.createdAt },
    })
      .sort({ createdAt: 1 })
      .select('tripId builtyId builtyIds')
      .lean()

    if (nextTrip) {
      const nextTripBuiltyIds = []
      if (nextTrip.builtyId) nextTripBuiltyIds.push(nextTrip.builtyId)
      if (Array.isArray(nextTrip.builtyIds)) {
        nextTripBuiltyIds.push(...nextTrip.builtyIds)
      }

      if (nextTripBuiltyIds.length > 0) {
        const firstBuiltyOfNextTrip = await Builty.findById(nextTripBuiltyIds[0])
          .select('fuel')
          .lean()

        if (firstBuiltyOfNextTrip) {
          nextTripInfo = {
            message: "Fuel fetched successfully from next trip's first builty",
            nextTripId: nextTrip.tripId || nextTrip._id,
            firstBuiltyId: nextTripBuiltyIds[0],
            fuel: firstBuiltyOfNextTrip.fuel || 0,
          }
        } else {
          nextTripInfo = {
            message: 'Next trip exists, but the first builty was not found',
            nextTripId: nextTrip.tripId || nextTrip._id,
            firstBuiltyId: nextTripBuiltyIds[0],
            fuel: 0,
          }
        }
      } else {
        nextTripInfo = {
          message: 'Next trip exists, but no builtys are attached to it',
          nextTripId: nextTrip.tripId || nextTrip._id,
          firstBuiltyId: null,
          fuel: 0,
        }
      }
    }
  }

  // Get start and end odometer readings: prefer Trip model readings if set, fallback to builtys
  let startOdometerReading =
    trip.startOdometerReading !== undefined && trip.startOdometerReading !== null
      ? trip.startOdometerReading
      : 0
  let endOdometerReading =
    trip.endOdometerReading !== undefined && trip.endOdometerReading !== null
      ? trip.endOdometerReading
      : 0

  const currentBuiltyIds = []
  if (trip.builtyId) currentBuiltyIds.push(trip.builtyId)
  if (Array.isArray(trip.builtyIds)) currentBuiltyIds.push(...trip.builtyIds)

  if (currentBuiltyIds.length > 0 && (!startOdometerReading || !endOdometerReading)) {
    const [firstBuilty, lastBuilty] = await Promise.all([
      Builty.findById(currentBuiltyIds[0]).select('startOdometerReading').lean(),
      Builty.findById(currentBuiltyIds[currentBuiltyIds.length - 1])
        .select('endOdometerReading')
        .lean(),
    ])

    if (!startOdometerReading && firstBuilty)
      startOdometerReading = firstBuilty.startOdometerReading || 0
    if (!endOdometerReading && lastBuilty) endOdometerReading = lastBuilty.endOdometerReading || 0
  }

  // Bhatta Days Calculation (IST based)
  let totalBhattaDays = null
  let currentBhattaDays = null

  const getISTDayTimestamp = (dateInput) => {
    if (!dateInput) return null
    const d = new Date(dateInput)
    if (isNaN(d.getTime())) return null
    const istDate = new Date(d.getTime() + 5.5 * 60 * 60 * 1000)
    istDate.setUTCHours(0, 0, 0, 0)
    return istDate.getTime()
  }

  if (trip.loadingStartDate) {
    const startISTDay = getISTDayTimestamp(trip.loadingStartDate)
    const currentEndISTDay = getISTDayTimestamp(trip.unloadingEndDate || new Date())

    if (startISTDay !== null && currentEndISTDay !== null) {
      const diffTimeCurrent = currentEndISTDay - startISTDay
      currentBhattaDays = Math.max(1, Math.floor(diffTimeCurrent / (1000 * 60 * 60 * 24)) + 1)
    }

    if (trip.unloadingEndDate) {
      const endISTDay = getISTDayTimestamp(trip.unloadingEndDate)
      if (startISTDay !== null && endISTDay !== null) {
        const diffTimeTotal = endISTDay - startISTDay
        totalBhattaDays = Math.max(1, Math.floor(diffTimeTotal / (1000 * 60 * 60 * 24)) + 1)
      }
    }
  }

  return {
    nextTripFuel: nextTripInfo,
    startOdometerReading,
    endOdometerReading,
    totalBhattaDays,
    currentBhattaDays,
  }
}

const sendPublicBuiltyFile = async (req, res, pathField, urlField, selfRoutePrefix) => {
  try {
    const fs = require('fs')
    const path = require('path')
    const builty = await Builty.findById(req.params.id).select(`${pathField} ${urlField}`)
    if (!builty) {
      return res.status(404).json({ message: 'Kata Pauti not found' })
    }

    let relPath = builty[pathField]
    if (!relPath && builty[urlField]) {
      try {
        const parsed = new URL(builty[urlField], 'http://localhost')
        if (parsed.pathname.startsWith('/uploads/')) {
          relPath = parsed.pathname
        }
      } catch (_) {}
    }

    if (relPath) {
      const cleanRel = relPath.replace(/^\/+/, '').replace(/\.\./g, '')
      const physicalPath = path.join(process.cwd(), 'public', cleanRel)
      if (fs.existsSync(physicalPath)) {
        return res.sendFile(physicalPath)
      }
    }

    if (builty[urlField] && !builty[urlField].includes(`${selfRoutePrefix}${builty._id}`)) {
      return res.redirect(builty[urlField])
    }

    return res.status(404).json({ message: 'Kata Pauti file not found' })
  } catch (error) {
    return res.status(500).json({ message: 'Error retrieving Kata Pauti', error: error.message })
  }
}

exports.getPublicKataPauti = (req, res) =>
  sendPublicBuiltyFile(req, res, 'loadingKataPautiPath', 'loadingKataPautiUrl', '/api/kp/')

exports.getPublicUnloadingKataPauti = (req, res) =>
  sendPublicBuiltyFile(req, res, 'unloadingKataPautiPath', 'unloadingKataPautiUrl', '/api/ukp/')

const escapeRegex = (val = '') => String(val).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

const getPublicBaseUrl = (req) => {
  const raw =
    process.env.PUBLIC_BACKEND_URL ||
    process.env.BACKEND_URL ||
    process.env.API_URL ||
    `${req.headers['x-forwarded-proto'] || req.protocol}://${
      req.headers['x-forwarded-host'] || req.get('host')
    }`
  return String(raw || '').trim().replace(/\/+$/, '').replace(/\/api$/i, '')
}

const STAGE_LABELS = {
  BOOKING_CREATED: 'Booking Created',
  BOOKING_UPDATED: 'Booking Updated',
  VEHICLE_DRIVER_ASSIGNED: 'Vehicle & Driver Assigned',
  LOADING_COMPLETED: 'Loading Completed',
  DISPATCHED: 'Dispatched (Vehicle Out)',
  BILTY_LR_GENERATED: 'Bilty / LR Generated',
  IN_TRANSIT: 'In Transit',
  REACHED_DESTINATION: 'Reached Destination',
  UNLOADING_COMPLETED: 'Unloading Completed',
  DELIVERED: 'Delivered / Completed',
}

exports.getPublicBuiltyTracking = async (req, res) => {
  try {
    const rawId = decodeURIComponent(String(req.params.id || '').trim())
    if (!rawId) {
      return res.status(400).json({ message: 'Tracking ID or TP No is required' })
    }

    const selectFields = [
      'tpNo',
      'docNo',
      'date',
      'consignerName',
      'consigneeName',
      'pickupLocation',
      'destinationLocation',
      'pickupLocationId',
      'destinationLocationId',
      'vehicleOwnership',
      'vehicleNumber',
      'vehicleId',
      'driverId',
      'products',
      'numberOfBags',
      'bagType',
      'netWeight',
      'loadingEmptyWeight',
      'loadingLoadedWeight',
      'loadingMaterialWeight',
      'deliveryLoadedWeight',
      'deliveryEmptyWeight',
      'deliveryMaterialWeight',
      'loadingKataPautiUrl',
      'loadingKataPautiPath',
      'unloadingKataPautiUrl',
      'unloadingKataPautiPath',
      'status',
      'deliveryStatus',
      'isLessDelivered',
      'dispatchDate',
      'completedAt',
      'cancelledAt',
      'cancelReason',
      'supervisorId',
      'createdAt',
      'updatedAt',
    ].join(' ')

    let builty = null
    if (mongoose.Types.ObjectId.isValid(rawId) && String(new mongoose.Types.ObjectId(rawId)) === rawId) {
      builty = await Builty.findById(rawId)
        .select(selectFields)
        .populate('driverId', 'name')
        .populate('vehicleId', 'vehicleNumber make')
        .populate('pickupLocationId', 'locationName latitude longitude')
        .populate('destinationLocationId', 'locationName latitude longitude')
        .lean()
    }

    if (!builty) {
      builty = await Builty.findOne({
        tpNo: new RegExp(`^${escapeRegex(rawId)}$`, 'i'),
      })
        .sort({ createdAt: -1 })
        .select(selectFields)
        .populate('driverId', 'name')
        .populate('vehicleId', 'vehicleNumber make')
        .populate('pickupLocationId', 'locationName latitude longitude')
        .populate('destinationLocationId', 'locationName latitude longitude')
        .lean()
    }

    if (!builty) {
      return res.status(404).json({ message: 'Consignment not found for the given Tracking ID or TP No' })
    }

    const baseUrl = getPublicBaseUrl(req)

    const [companySettings, whatsappLogs, deviceInfo] = await Promise.all([
      builty.supervisorId
        ? CompanySettings.findOne({ supervisorId: builty.supervisorId })
            .select('companyName companyLogoUrl companyLogoPath address mobileNumber email')
            .lean()
            .catch(() => null)
        : Promise.resolve(null),
      WhatsAppMessageLog.find({ builtyId: builty._id, status: { $ne: 'failed' } })
        .select('stage documentType status sentAt deliveredAt createdAt')
        .sort({ createdAt: -1 })
        .limit(50)
        .lean()
        .catch(() => []),
      builty.vehicleNumber
        ? Device.findOne({ name: builty.vehicleNumber })
            .select('name deviceId status speed lastUpdate')
            .lean()
            .catch(() => null)
        : Promise.resolve(null),
    ])

    let lastGpsPosition = null
    if (deviceInfo?.deviceId != null && !Number.isNaN(Number(deviceInfo.deviceId))) {
      lastGpsPosition = await History.findOne({
        deviceId: Number(deviceInfo.deviceId),
        latitude: { $ne: null },
        longitude: { $ne: null },
      })
        .sort({ fixTime: -1, createdAt: -1 })
        .select('latitude longitude address speed fixTime deviceTime serverTime attributes.ignition attributes.motion')
        .lean()
        .catch(() => null)
    }

    let companyLogoPath = null
    let companyLogoUrl = null
    if (companySettings?.companyLogoPath) {
      const cleanLogoPath = companySettings.companyLogoPath.startsWith('/')
        ? companySettings.companyLogoPath
        : `/${companySettings.companyLogoPath}`
      companyLogoPath = cleanLogoPath
      companyLogoUrl = `${baseUrl}${cleanLogoPath}`
    } else if (companySettings?.companyLogoUrl) {
      companyLogoUrl = companySettings.companyLogoUrl
    }

    const hasLoadingKP = Boolean(builty.loadingKataPautiUrl || builty.loadingKataPautiPath)
    const hasUnloadingKP = Boolean(builty.unloadingKataPautiUrl || builty.unloadingKataPautiPath)

    const loadingKataPautiPath = hasLoadingKP ? `/kp/${builty._id}` : null
    const unloadingKataPautiPath = hasUnloadingKP ? `/ukp/${builty._id}` : null
    const loadingKataPautiUrl = hasLoadingKP
      ? `${baseUrl}/api/kp/${builty._id}`
      : null
    const unloadingKataPautiUrl = hasUnloadingKP
      ? `${baseUrl}/api/ukp/${builty._id}`
      : null

    const hasLoadingWeight =
      builty.loadingMaterialWeight !== null && builty.loadingMaterialWeight !== undefined
    const hasUnloadingWeight =
      builty.deliveryMaterialWeight !== null && builty.deliveryMaterialWeight !== undefined

    const stageLogMap = {}
    for (const log of whatsappLogs) {
      if (log.stage && !stageLogMap[log.stage]) {
        stageLogMap[log.stage] = log.sentAt || log.createdAt
      }
    }

    const isCancelled = builty.status === 'Cancelled'
    const isCompleted = builty.status === 'Completed'
    const isDispatched = builty.status === 'Dispatched' || isCompleted || Boolean(builty.dispatchDate)
    const isLoadingDone =
      hasLoadingKP || isDispatched || Boolean(stageLogMap.LOADING_COMPLETED)
    const isInTransit =
      isDispatched && (isCompleted || Boolean(stageLogMap.IN_TRANSIT) || builty.status === 'Dispatched')

    const steps = [
      {
        key: 'BOOKING_CREATED',
        label: 'Booking Created',
        completed: true,
        current: !isCancelled && !isLoadingDone && !isDispatched && !isCompleted,
        timestamp: builty.createdAt || builty.date || null,
      },
      {
        key: 'LOADING_COMPLETED',
        label: 'Loading Completed',
        completed: isLoadingDone,
        current: !isCancelled && isLoadingDone && !isDispatched && !isCompleted,
        timestamp: stageLogMap.LOADING_COMPLETED || (isLoadingDone ? builty.dispatchDate || builty.updatedAt : null),
      },
      {
        key: 'DISPATCHED',
        label: 'Dispatched',
        completed: isDispatched,
        current: false,
        timestamp: builty.dispatchDate || stageLogMap.DISPATCHED || null,
      },
      {
        key: 'IN_TRANSIT',
        label: 'In Transit',
        completed: isCompleted || Boolean(stageLogMap.REACHED_DESTINATION) || hasUnloadingKP || hasUnloadingWeight,
        current: !isCancelled && builty.status === 'Dispatched',
        timestamp: stageLogMap.IN_TRANSIT || builty.dispatchDate || null,
      },
      {
        key: 'DELIVERED',
        label: isCompleted && builty.isLessDelivered ? 'Less Delivered' : 'Delivered / Completed',
        completed: isCompleted,
        current: !isCancelled && isCompleted,
        timestamp: builty.completedAt || stageLogMap.DELIVERED || null,
      },
    ]

    const pickupName =
      builty.pickupLocation || builty.pickupLocationId?.locationName || 'Origin'
    const destinationName =
      builty.destinationLocation || builty.destinationLocationId?.locationName || 'Destination'

    const timeline = []

    if (isCancelled) {
      timeline.push({
        id: 'milestone-cancelled',
        stage: 'CANCELLED',
        title: 'Consignment Cancelled',
        location: pickupName,
        remark: builty.cancelReason || 'Consignment was cancelled',
        timestamp: builty.cancelledAt || builty.updatedAt,
        variant: 'danger',
      })
    }

    if (isCompleted) {
      timeline.push({
        id: 'milestone-delivered',
        stage: 'DELIVERED',
        title: builty.isLessDelivered ? 'Completed (Less Delivered)' : 'Delivered / Completed',
        location: destinationName,
        remark: hasUnloadingWeight
          ? `Unloaded weight recorded: ${(Number(builty.deliveryMaterialWeight) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })} Qtl`
          : `Consignment marked as ${builty.deliveryStatus || 'Delivered'}`,
        timestamp: builty.completedAt || builty.updatedAt,
        variant: 'success',
      })
    }

    if (isDispatched) {
      timeline.push({
        id: 'milestone-dispatched',
        stage: 'DISPATCHED',
        title: 'Dispatched (Vehicle Out)',
        location: pickupName,
        remark: `Vehicle ${builty.vehicleNumber} departed for ${destinationName}`,
        timestamp: builty.dispatchDate || builty.updatedAt,
        variant: 'primary',
      })
    }

    if (isLoadingDone) {
      timeline.push({
        id: 'milestone-loading',
        stage: 'LOADING_COMPLETED',
        title: 'Loading Completed',
        location: pickupName,
        remark: hasLoadingWeight
          ? `Loaded material weight: ${(Number(builty.loadingMaterialWeight) / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })} Qtl`
          : 'Loading & weighment completed',
        timestamp: stageLogMap.LOADING_COMPLETED || builty.dispatchDate || builty.updatedAt,
        variant: 'info',
      })
    }

    timeline.push({
      id: 'milestone-created',
      stage: 'BOOKING_CREATED',
      title: 'Booking Created',
      location: pickupName,
      remark: `Consignment registered (TP No: ${builty.tpNo})`,
      timestamp: builty.createdAt || builty.date,
      variant: 'secondary',
    })

    const seenLogKeys = new Set()
    for (const log of whatsappLogs) {
      const stage = log.stage || ''
      if (!stage) continue
      const ts = log.sentAt || log.createdAt
      const minuteBucket = ts ? Math.floor(new Date(ts).getTime() / 60000) : 0
      const dedupeKey = `${stage}:${minuteBucket}`
      if (seenLogKeys.has(dedupeKey)) continue
      seenLogKeys.add(dedupeKey)

      if (
        stage === 'BOOKING_CREATED' ||
        stage === 'LOADING_COMPLETED' ||
        stage === 'DISPATCHED' ||
        stage === 'DELIVERED'
      ) {
        continue
      }

      const stageLocation =
        stage === 'REACHED_DESTINATION' || stage === 'UNLOADING_COMPLETED'
          ? destinationName
          : stage === 'IN_TRANSIT'
            ? 'In Transit'
            : pickupName

      timeline.push({
        id: `wa-${log._id}`,
        stage,
        title: log.documentType ? `${log.documentType} Shared` : STAGE_LABELS[stage] || stage,
        location: stageLocation,
        remark: 'Lifecycle status update recorded',
        timestamp: ts,
        variant: 'primary',
      })
    }

    timeline.sort((a, b) => {
      const ta = a.timestamp ? new Date(a.timestamp).getTime() : 0
      const tb = b.timestamp ? new Date(b.timestamp).getTime() : 0
      return tb - ta
    })

    const sanitizedProducts = Array.isArray(builty.products)
      ? builty.products.map((p) => ({
          productName: p.productName,
          quantity: p.quantity,
          unit: p.unit,
          totalBags: p.totalBags,
        }))
      : []

    return res.status(200).json({
      trackingId: String(builty._id),
      tpNo: builty.tpNo,
      docNo: builty.docNo || null,
      status: builty.status,
      deliveryStatus: builty.deliveryStatus || null,
      isLessDelivered: Boolean(builty.isLessDelivered),
      bookingDate: builty.date || builty.createdAt,
      dispatchDate: builty.dispatchDate || null,
      completedAt: builty.completedAt || null,
      cancelledAt: builty.cancelledAt || null,
      cancelReason: builty.cancelReason || null,
      lastUpdatedAt: timeline[0]?.timestamp || builty.updatedAt || builty.createdAt,
      company: {
        name: companySettings?.companyName || 'FMS Logistics',
        logoUrl: companyLogoUrl,
        logoPath: companyLogoPath,
        address: companySettings?.address || '',
        phone: companySettings?.mobileNumber || '',
        email: companySettings?.email || '',
      },
      parties: {
        consignerName: builty.consignerName || '',
        consigneeName: builty.consigneeName || '',
      },
      route: {
        pickupLocation: pickupName,
        destinationLocation: destinationName,
        pickupCoords:
          builty.pickupLocationId?.latitude != null && builty.pickupLocationId?.longitude != null
            ? {
                lat: Number(builty.pickupLocationId.latitude),
                lng: Number(builty.pickupLocationId.longitude),
              }
            : null,
        destinationCoords:
          builty.destinationLocationId?.latitude != null &&
          builty.destinationLocationId?.longitude != null
            ? {
                lat: Number(builty.destinationLocationId.latitude),
                lng: Number(builty.destinationLocationId.longitude),
              }
            : null,
      },
      vehicle: {
        vehicleNumber: builty.vehicleNumber,
        ownership: builty.vehicleOwnership,
        make: builty.vehicleId?.make || null,
      },
      driver: {
        name: builty.driverId?.name || null,
      },
      cargo: {
        products: sanitizedProducts,
        numberOfBags: builty.numberOfBags || 0,
        bagType: builty.bagType || null,
        loadingMaterialWeight: builty.loadingMaterialWeight ?? null,
        deliveryMaterialWeight: builty.deliveryMaterialWeight ?? null,
        netWeight: builty.netWeight || 0,
      },
      documents: {
        loadingKataPautiUrl,
        loadingKataPautiPath,
        unloadingKataPautiUrl,
        unloadingKataPautiPath,
      },
      telemetry:
        deviceInfo || lastGpsPosition
          ? {
              status: deviceInfo?.status || null,
              speed: lastGpsPosition?.speed ?? deviceInfo?.speed ?? null,
              lastUpdate:
                lastGpsPosition?.fixTime ||
                lastGpsPosition?.deviceTime ||
                lastGpsPosition?.serverTime ||
                deviceInfo?.lastUpdate ||
                null,
              latitude:
                lastGpsPosition?.latitude != null ? Number(lastGpsPosition.latitude) : null,
              longitude:
                lastGpsPosition?.longitude != null ? Number(lastGpsPosition.longitude) : null,
              address: lastGpsPosition?.address || null,
              ignition: lastGpsPosition?.attributes?.ignition ?? null,
              motion: lastGpsPosition?.attributes?.motion ?? null,
            }
          : null,
      steps,
      timeline,
    })
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching consignment tracking details',
      error: error.message,
    })
  }
}

exports.getPublicBuiltyInvoice = async (req, res) => {
  try {
    const rawId = decodeURIComponent(String(req.params.id || '').trim())
    if (!rawId) {
      return res.status(400).json({ message: 'Invoice / Builty ID is required' })
    }

    let builty = null
    if (mongoose.Types.ObjectId.isValid(rawId) && String(new mongoose.Types.ObjectId(rawId)) === rawId) {
      builty = await Builty.findById(rawId)
        .populate('driverId', 'name')
        .populate('vehicleId', 'vehicleName make model')
        .lean()
    }
    if (!builty) {
      const escaped = rawId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      builty = await Builty.findOne({ tpNo: { $regex: `^${escaped}$`, $options: 'i' } })
        .sort({ createdAt: -1 })
        .populate('driverId', 'name')
        .populate('vehicleId', 'vehicleName make model')
        .lean()
    }

    if (!builty) {
      return res.status(404).json({ message: 'Builty / Invoice not found' })
    }

    const BuiltyInvoice = require('../model/builtyInvoiceModel')
    const [companySettings, invoiceDoc] = await Promise.all([
      builty.supervisorId
        ? CompanySettings.findOne({ supervisorId: builty.supervisorId })
            .select('companyName address mobileNumber email gstNumber companyLogoPath companyLogoUrl')
            .lean()
        : Promise.resolve(null),
      BuiltyInvoice.findOne({ builtyId: builty._id }).lean(),
    ])

    const baseUrl = getPublicBaseUrl(req)
    let logoPath = null
    let logoUrl = null
    if (companySettings?.companyLogoPath) {
      const normalized = String(companySettings.companyLogoPath).startsWith('/')
        ? companySettings.companyLogoPath
        : `/${companySettings.companyLogoPath}`
      logoPath = normalized.startsWith('/api/') ? normalized : `/api${normalized}`
      logoUrl = `${baseUrl}${logoPath}`
    } else if (companySettings?.companyLogoUrl) {
      logoUrl = companySettings.companyLogoUrl
    }

    const invoicePdfPath = invoiceDoc?.invoicePdf?.filePath
      ? (() => {
          const p = String(invoiceDoc.invoicePdf.filePath).startsWith('/')
            ? invoiceDoc.invoicePdf.filePath
            : `/${invoiceDoc.invoicePdf.filePath}`
          return p.startsWith('/api/') ? p : `/api${p}`
        })()
      : null

    const rate = Number(builty.transportRateAmount ?? builty.fareAmount ?? 0)
    const rateType = builty.transportRateType || 'fixed'
    const weightKG =
      builty.loadingMaterialWeight !== undefined && builty.loadingMaterialWeight !== null
        ? Number(builty.loadingMaterialWeight)
        : Number(builty.netWeight) || 0

    let basicFreight = rate
    if (rateType === 'per_quintal') {
      basicFreight = rate * (weightKG / 100)
    } else if (rateType === 'per_ton') {
      basicFreight = rate * (weightKG / 1000)
    }

    const shortageDeduction = Number(builty.paymentCutAmount) || 0
    const loadingCharge = Number(builty.loadingCharge) || 0
    const loadKataCharge = Number(builty.loadKataCharge) || 0
    const unLoadingCharge = Number(builty.unLoadingCharge) || 0
    const unLoadKataCharge = Number(builty.unLoadKataCharge) || 0
    const advanceAmount = Number(builty.advanceAmount) || 0
    const computedTotal = Math.max(0, basicFreight - shortageDeduction)

    const totalAmount =
      invoiceDoc?.totalAmount !== undefined ? Number(invoiceDoc.totalAmount) : computedTotal
    const paidAmount =
      invoiceDoc?.paidAmount !== undefined ? Number(invoiceDoc.paidAmount) : advanceAmount
    const pendingAmount =
      invoiceDoc?.pendingAmount !== undefined
        ? Number(invoiceDoc.pendingAmount)
        : Math.max(0, totalAmount - paidAmount)
    const paymentStatus = invoiceDoc?.paymentStatus || builty.paymentStatus || 'Pending'

    const products = Array.isArray(builty.products)
      ? builty.products.map((p) => ({
          productName: p.productName || 'Goods',
          quantity: p.quantity ?? 0,
          unit: p.unit || '',
          totalBags: p.totalBags || 0,
        }))
      : []

    return res.status(200).json({
      id: String(builty._id),
      invoiceNo: invoiceDoc?.invoiceNo || builty.tpNo || 'N/A',
      tpNo: builty.tpNo || 'N/A',
      docNo: builty.docNo || '',
      date: builty.date || builty.createdAt || null,
      completedAt: builty.completedAt || null,
      status: builty.status || 'Created',
      deliveryStatus: builty.deliveryStatus || 'Delivered',
      company: {
        name: companySettings?.companyName || 'Fleet Management System',
        address: companySettings?.address || '',
        mobileNumber: companySettings?.mobileNumber || '',
        email: companySettings?.email || '',
        gstNumber: companySettings?.gstNumber || '',
        logoPath,
        logoUrl,
      },
      consignerName: builty.consignerName || 'N/A',
      consigneeName: builty.consigneeName || 'N/A',
      pickupLocation: builty.pickupLocation || 'N/A',
      destinationLocation: builty.destinationLocation || 'N/A',
      vehicleNumber: builty.vehicleNumber || 'N/A',
      driverName: builty.driverId?.name || 'N/A',
      products,
      numberOfBags: builty.numberOfBags || 0,
      loadingMaterialWeight: builty.loadingMaterialWeight ?? null,
      deliveryMaterialWeight: builty.deliveryMaterialWeight ?? null,
      charges: {
        rate,
        rateType,
        basicFreight,
        shortageDeduction,
        loadingCharge,
        loadKataCharge,
        unLoadingCharge,
        unLoadKataCharge,
        advanceAmount,
        totalAmount,
        paidAmount,
        pendingAmount,
        paymentStatus,
      },
      invoicePdfPath,
      invoicePdfUrl: invoicePdfPath ? `${baseUrl}${invoicePdfPath}` : null,
    })
  } catch (error) {
    return res.status(500).json({
      message: 'Error fetching invoice details',
      error: error.message,
    })
  }
}
