const DriverExpenseImage = require('../model/driverExpenseImageModel.js')
const WalletLedger = require('../model/WalletLedger')
const DriverExpense = require('../model/driverExpenseModel.js')
const Driver = require('../model/driverModel.js')
const Trip = require('../model/tripModel.js')
const Builty = require('../model/builtyModel.js')
const { compressImage, resolveTripAndActiveBuilty } = require('../utils/helperFunctions.js')
const { withdrawFundsForDriver, updateLedgerForAmountChange } = require('./ledgerController.js')
const { notifySupervisorDriverExpense } = require('../services/notificationService.js')
const { logAction } = require('../utils/logger.js')

exports.addExpense = async (req, res) => {
  try {
    if (req.user.role !== 'driver' && req.user.role !== 'user')
      return res.status(403).json({ success: false, message: 'Unauthorized access' })

    const { amount, shopName, location, description, date, paymentMode, lat, long, bhattaDay } =
      req.body
    let driverId

    if (req.user.role === 'driver') driverId = req.user.id
    else if (req.user.role === 'user' || req.user.role === 'worker') driverId = req.body.driverId

    if (!driverId) return res.status(400).json({ message: 'Driver ID is required' })

    const driver = await Driver.findById(driverId).populate('deviceId', 'vehicleNumber')
    if (!driver || !driver?.deviceId)
      return res.status(400).json({ message: 'Driver not found or no assigned vehicle' })

    const billImg = req.files?.['billImg']?.[0]
    let billImgId = null

    if (billImg) {
      const mime = billImg.mimetype

      if (mime.startsWith('image/')) {
        const { base64Data, contentType } = await compressImage(billImg)
        const imgDoc = new DriverExpenseImage({
          base64Data,
          contentType,
        })
        await imgDoc.save()
        billImgId = imgDoc._id
      } else if (mime === 'application/pdf') {
        const base64PDF = billImg.buffer.toString('base64')
        const pdfDoc = new DriverExpenseImage({
          base64Data: base64PDF,
          contentType: mime,
        })
        await pdfDoc.save()
        billImgId = pdfDoc._id
      } else {
        return res.status(400).json({ message: 'Only image or PDF files are allowed' })
      }
    }

    const { trip, activeBuiltyId } = await resolveTripAndActiveBuilty(req.body.builtyId, driver)

    const newExpense = new DriverExpense({
      driverId,
      vehicleId: driver.deviceId._id,
      vehicleName: driver.deviceId.vehicleNumber,
      amount,
      bhattaDay: bhattaDay !== undefined ? Number(bhattaDay) : undefined,
      shopName,
      location,
      description,
      date,
      billImg: billImgId,
      paymentMode,
      lat,
      long,
      builtyId: activeBuiltyId,
    })

    await newExpense.save()

    const targetTripId = trip ? trip._id : driver.currentTripId
    if (targetTripId) {
      await Trip.findByIdAndUpdate(targetTripId, {
        $inc: { spentAmount: amount },
      })
    }
    await handleWalletWithdrawal(req, trip, driver, newExpense)

    const targetSupervisorId = trip?.supervisorId || driver.supervisor
    const targetSupervisorModel = driver?.supervisorModel || trip?.supervisorModel
    if (targetSupervisorId) {
      notifySupervisorDriverExpense(
        targetSupervisorId,
        targetSupervisorModel,
        driver,
        newExpense,
      ).catch((error) => {
        console.error('Async driver expense notification error:', error)
      })
    }

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'CREATE',
        module: 'DriverExpense',
        recordId: newExpense._id,
        oldData: null,
        newData:
          newExpense && typeof newExpense.toObject === 'function'
            ? newExpense.toObject()
            : newExpense,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for addExpense:', logError)
    }

    return res.status(201).json(newExpense)
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'CREATE',
        module: 'DriverExpense',
        recordId: null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}

    console.error(error.message)
    return res.status(500).json({ message: 'Error saving expense', error: error.message })
  }
}
const handleWalletWithdrawal = async (req, trip, driver, newExpense) => {
  try {
    let currentTrip = trip
    let activeBuiltyId = newExpense?.builtyId

    if (!activeBuiltyId || !currentTrip) {
      const resolved = await resolveTripAndActiveBuilty(req.body.builtyId, driver)
      if (!activeBuiltyId) activeBuiltyId = resolved.activeBuiltyId
      if (!currentTrip) currentTrip = resolved.trip
    }

    // 2. Only proceed if payment mode is cash
    if (req.body.paymentMode === 'cash') {
      const withdrawalPayload = {
        driverId: newExpense.driverId,
        supervisorId: currentTrip?.supervisorId,
        vehicleId: driver.deviceId._id,
        amount: newExpense.amount,
        tripId: currentTrip?._id || driver.currentTripId,
        builtyId: activeBuiltyId,
        actionBy: req.user.id,
        expenseId: newExpense._id,
      }

      console.log('Attempting to withdraw funds with payload:', withdrawalPayload)

      // 3. Call the function and await the result
      const result = await withdrawFundsForDriver(withdrawalPayload)

      console.log('Successfully added WalletLedger entry:', result._id)
    } else {
      console.log(
        "Skipping wallet withdrawal: paymentMode is not 'cash'. Current mode:",
        req.body.paymentMode,
      )
    }
  } catch (error) {
    // 4. If an error occurs (e.g., Insufficient funds or DB failure), log it clearly
    console.error('ERROR: Failed to add WalletLedger entry.')
    console.error('Error Message:', error.message)
  }
}
exports.updateExpense = async (req, res) => {
  try {
    if (req.user.role !== 'driver' && req.user.role !== 'user')
      return res.status(403).json({ success: false, message: 'Unauthorized access' })

    console.log('Request Body:', req.body)
    console.log('Expense ID from params:', req.params.id)

    const { amount, shopName, location, description, date, paymentMode, lat, long, bhattaDay } =
      req.body
    let driverId

    if (req.user.role === 'driver') driverId = req.user.id
    else if (req.user.role === 'user' || req.user.role === 'worker') driverId = req.body.driverId

    if (!driverId) return res.status(400).json({ message: 'Driver ID is required' })

    const driver = await Driver.findById(driverId).populate('deviceId', 'vehicleNumber')
    if (!driver || !driver?.deviceId)
      return res.status(400).json({ message: 'Driver not found or no assigned vehicle' })

    const existingExpense = await DriverExpense.findById(req.params.id).populate(
      'driverId',
      'currentTripId',
    )
    if (!existingExpense)
      return res.status(404).json({ success: false, message: 'Expense not found' })

    const oldExpenseSnapshot =
      existingExpense && typeof existingExpense.toObject === 'function'
        ? existingExpense.toObject()
        : existingExpense

    if (existingExpense.driverId._id.toString() !== driverId.toString()) {
      return res
        .status(403)
        .json({ message: 'Unauthorized: Expense does not belong to the specified driver' })
    }

    let billImgId = existingExpense.billImg
    const billImg = req.files?.['billImg']?.[0]

    if (billImg) {
      const mime = billImg.mimetype
      if (mime.startsWith('image/')) {
        const { base64Data, contentType } = await compressImage(billImg)
        if (billImgId) {
          await DriverExpenseImage.findByIdAndUpdate(billImgId, { base64Data, contentType })
        } else {
          const newImage = new DriverExpenseImage({ base64Data, contentType })
          const savedImg = await newImage.save()
          billImgId = savedImg._id
        }
      } else if (mime === 'application/pdf') {
        const base64PDF = billImg.buffer.toString('base64')
        if (billImgId) {
          await DriverExpenseImage.findByIdAndUpdate(billImgId, {
            base64Data: base64PDF,
            contentType: mime,
          })
        } else {
          const pdfDoc = new DriverExpenseImage({ base64Data: base64PDF, contentType: mime })
          await pdfDoc.save()
          billImgId = pdfDoc._id
        }
      } else {
        return res.status(400).json({ message: 'Only image or PDF files are allowed' })
      }
    }

    const updateData = {
      vehicleId: driver.deviceId._id,
      vehicleName: driver.deviceId.vehicleNumber,
      ...(amount !== undefined && { amount }),
      ...(bhattaDay !== undefined && { bhattaDay: Number(bhattaDay) }),
      ...(shopName !== undefined && { shopName }),
      ...(location !== undefined && { location }),
      ...(description !== undefined && { description }),
      ...(date !== undefined && { date }),
      ...(paymentMode !== undefined && { paymentMode }),
      ...(lat !== undefined && { lat }),
      ...(long !== undefined && { long }),
      ...(billImgId && { billImg: billImgId }),
    }

    await DriverExpense.findByIdAndUpdate(req.params.id, updateData)

    // --- Ledger Logic with added logs ---
    const newAmount = amount !== undefined ? Number(amount) : undefined
    const oldAmount = Number(existingExpense.amount || 0)
    const amountDifference = newAmount !== undefined ? newAmount - oldAmount : 0

    console.log(
      `[DEBUG] New Amount: ${newAmount}, Old Amount: ${oldAmount}, Diff: ${amountDifference}`,
    )

    if (newAmount !== undefined && amountDifference !== 0) {
      console.log('[DEBUG] Updating Trip and Ledger...')

      await Trip.findByIdAndUpdate(existingExpense.driverId.currentTripId, {
        $inc: { spentAmount: amountDifference },
      })

      try {
        await updateLedgerForAmountChange(req.params.id, newAmount, req.user.id)
        console.log('Ledger updated successfully.')
      } catch (ledgerError) {
        console.warn(
          `[Ledger Warning] Ledger update failed for Expense ${req.params.id}: ${ledgerError.message}`,
        )
      }
    } else {
      console.log('[DEBUG] Ledger update skipped: Amount not changed or not provided.')
    }

    try {
      const updatedExpense = await DriverExpense.findById(req.params.id).lean()
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'UPDATE',
        module: 'DriverExpense',
        recordId: req.params.id,
        oldData: oldExpenseSnapshot,
        newData: updatedExpense,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for updateExpense:', logError)
    }

    return res.json({ success: true, message: 'Expense updated successfully' })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'UPDATE',
        module: 'DriverExpense',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}

    console.error('Error in updateExpense:', error.message)
    return res.status(500).json({ message: 'Error updating expense', error: error.message })
  }
}

exports.deleteExpense = async (req, res) => {
  try {
    if (req.user.role !== 'driver' && req.user.role !== 'user')
      return res.status(403).json({ success: false, message: 'Unauthorized access' })

    const expense = await DriverExpense.findById(req.params.id).populate(
      'driverId',
      'currentTripId supervisor',
    )
    if (!expense) return res.status(404).json({ message: 'Expense not found' })

    const oldExpenseSnapshot =
      expense && typeof expense.toObject === 'function' ? expense.toObject() : expense

    if (
      req.user.role === 'driver' &&
      expense.driverId._id.toString() !==
        (req.user.role === 'worker' ? req.user.supervisor : req.user.id).toString()
    ) {
      return res.status(403).json({ message: 'Unauthorized: Expense does not belong to you' })
    }

    if (
      req.user.role === 'user' &&
      expense.driverId.supervisor?.toString() !==
        (req.user.role === 'worker' ? req.user.supervisor : req.user.id).toString()
    ) {
      return res
        .status(403)
        .json({ message: 'Unauthorized: Expense does not belong to your driver' })
    }

    if (expense.billImg) await DriverExpenseImage.findByIdAndDelete(expense.billImg)

    // 2. Search for the ledger entry first
    const ledgerEntry = await WalletLedger.findOne({
      expenseId: req.params.id,
      expenseModel: 'DriverExpense',
    })

    // 3. Delete only if it exists
    if (ledgerEntry) {
      await WalletLedger.deleteOne({ _id: ledgerEntry._id })
      console.log('Ledger entry found and deleted.')
    }

    await Trip.findByIdAndUpdate(expense.driverId.currentTripId, {
      $inc: { spentAmount: -Number(expense.amount || 0) },
    })

    await DriverExpense.findByIdAndDelete(req.params.id)

    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'User',
        action: 'DELETE',
        module: 'DriverExpense',
        recordId: req.params.id,
        oldData: oldExpenseSnapshot,
        newData: null,
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        status: 'SUCCESS',
      })
    } catch (logError) {
      console.error('Audit log failed for deleteExpense:', logError)
    }

    return res.json({ message: 'Expense deleted successfully' })
  } catch (error) {
    try {
      await logAction({
        userId: req.user?._id || req.user?.id,
        userType: req.user?.role || 'System',
        action: 'DELETE',
        module: 'DriverExpense',
        recordId: req.params?.id || null,
        status: 'FAILED',
        ipAddress: req.ip,
        userAgent: req.headers ? req.headers['user-agent'] : null,
        apiEndpoint: req.originalUrl,
        requestMethod: req.method,
        error: error.message,
      })
    } catch (logErr) {}

    return res.status(500).json({ message: 'Error deleting expense', error: error.message })
  }
}

exports.getExpenseByDriverId = async (req, res) => {
  try {
    const driverId = req.params.id

    if (
      req.user.role === 'driver' &&
      driverId.toString() !==
        (req.user.role === 'worker' ? req.user.supervisor : req.user.id).toString()
    ) {
      return res.status(403).json({ message: 'Unauthorized access' })
    }

    if (req.user.role === 'user' || req.user.role === 'worker') {
      const driver = await Driver.findOne({
        _id: driverId,
        supervisor: req.user.role === 'worker' ? req.user.supervisor : req.user.id,
      })
      if (!driver) return res.status(403).json({ message: 'Unauthorized access' })
    }

    const expenses = await DriverExpense.find({ driverId })
      .populate('driverId', '-_id name ')
      .select('-__v')
      .sort({ createdAt: -1 })

    return res.status(200).json(
      expenses.map((item) => {
        return {
          _id: item._id,
          driverName: item.driverId?.name,
          vehicleName: item.vehicleName,
          amount: item.amount,
          bhattaDay: item.bhattaDay,
          shopName: item.shopName,
          location: item.location,
          description: item.description,
          date: item.date,
          paymentMode: item.paymentMode,
          billImg: item.billImg,
          lat: item.lat,
          long: item.long,
          createdAt: item.createdAt,
          updatedAt: item.updatedAt,
        }
      }),
    )
  } catch (error) {
    return res.status(500).json({ message: 'Error fetching expenses', error: error.message })
  }
}

exports.getAllExpense = async (req, res) => {
  try {
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined
    const page = Math.max(1, parseInt(req.query.page, 10) || 1)
    const limit = Math.max(1, parseInt(req.query.limit, 10) || 10)
    const skip = (page - 1) * limit
    const { search, startDate, endDate, supervisor, driverId, month, builtyId } = req.query

    const buildQuery = async (baseQuery = {}) => {
      const query = { ...baseQuery }

      if (month) {
        const [y, m] = String(month).split('-').map(Number)
        if (y && m) {
          query.date = {
            $gte: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)),
            $lte: new Date(Date.UTC(y, m, 0, 23, 59, 59, 999)),
          }
        }
      } else if (startDate && endDate) {
        const start = new Date(startDate)
        const end = new Date(endDate)
        end.setHours(23, 59, 59, 999)
        query.date = { $gte: start, $lte: end }
      }

      if (builtyId) {
        query.builtyId = builtyId
      }

      if (supervisor && req.user.role === 'superadmin') {
        const supDrivers = await Driver.find({ supervisor }).select('_id')
        query.driverId = { $in: supDrivers.map((d) => d._id) }
      }

      if (driverId && req.user.role !== 'driver') {
        query.driverId = driverId
      }

      if (search && String(search).trim()) {
        const regex = new RegExp(String(search).trim(), 'i')
        const matchedDrivers = await Driver.find({ name: regex }).select('_id')
        const matchedDriverIds = matchedDrivers.map((d) => d._id)

        const searchOr = [
          { shopName: regex },
          { location: regex },
          { description: regex },
          { paymentMode: regex },
        ]
        if (matchedDriverIds.length > 0 && !query.driverId) {
          searchOr.push({ driverId: { $in: matchedDriverIds } })
        }
        query.$or = searchOr
      }

      return query
    }

    const sendResult = async (query, selectFields = '-__v', populateDriver = true) => {
      if (!hasPagination) {
        let q = DriverExpense.find(query).select(selectFields).sort({ createdAt: -1 })
        if (populateDriver) q = q.populate('driverId', 'name currentVehicleName supervisor')
        const expenses = await q
        return res.status(200).json(expenses)
      }

      let q = DriverExpense.find(query)
        .select(selectFields)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
      if (populateDriver) q = q.populate('driverId', 'name currentVehicleName supervisor')

      const [expenses, total] = await Promise.all([q, DriverExpense.countDocuments(query)])
      return res.status(200).json({
        data: expenses,
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      })
    }

    if (req.user.role === 'superadmin') {
      const query = await buildQuery()
      return await sendResult(query)
    } else if (req.user.role === 'user' || req.user.role === 'worker') {
      const supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
      const drivers = await Driver.find({ supervisor: supervisorId }).select('_id')
      if (drivers.length === 0) {
        return hasPagination
          ? res.status(200).json({ data: [], total: 0, page, limit, totalPages: 1 })
          : res.status(200).json([])
      }

      const driverIds = drivers.map((driver) => driver._id)
      const query = await buildQuery({ driverId: { $in: driverIds } })
      return await sendResult(query)
    } else if (req.user.role === 'driver') {
      const driverId = req.user.id
      const query = await buildQuery({ driverId })
      return await sendResult(query, 'amount description createdAt ', false)
    } else {
      return res.status(403).json({ success: false, message: 'Unauthorized access' })
    }
  } catch (error) {
    return res.status(500).json({ message: 'Error fetching expenses', error: error.message })
  }
}

exports.getBillImageById = async (req, res) => {
  try {
    const imageId = req.params.id
    const imageDoc = await DriverExpenseImage.findById(imageId).select('-_id')
    if (!imageDoc) return res.status(404).json({ message: 'Bill image not found' })
    return res.json(imageDoc)
  } catch (error) {
    return res
      .status(500)
      .json({ message: 'Error retrieving image metadata', error: error.message })
  }
}

exports.getExpenseByExpenseId = async (req, res) => {
  try {
    const expense = await DriverExpense.findById(req.params.id)
      .populate('driverId', 'supervisor')
      .select(
        'driverId vehicleName amount bhattaDay shopName location description date paymentMode billImg lat long createdAt updatedAt',
      )

    if (!expense) return res.status(404).json({ message: 'Expense not found' })

    if (
      req.user.role === 'driver' &&
      expense.driverId._id.toString() !==
        (req.user.role === 'worker' ? req.user.supervisor : req.user.id).toString()
    ) {
      return res.status(403).json({ message: 'Unauthorized access' })
    }

    if (
      req.user.role === 'user' &&
      expense.driverId.supervisor?.toString() !==
        (req.user.role === 'worker' ? req.user.supervisor : req.user.id).toString()
    ) {
      return res.status(403).json({ message: 'Unauthorized access' })
    }

    return res.status(200).json(expense)
  } catch (error) {
    return res.status(500).json({ message: 'Error fetching expense', error: error.message })
  }
}

exports.getMonthlyDriverReport = async (req, res) => {
  try {
    const now = new Date()
    const month = Math.min(12, Math.max(1, parseInt(req.query.month, 10) || now.getMonth() + 1))
    const year = parseInt(req.query.year, 10) || now.getFullYear()

    // Support multiple months (comma-separated YYYY-MM)
    const monthsParam = req.query.months
      ? String(req.query.months)
          .split(',')
          .map((m) => m.trim())
          .filter(Boolean)
      : [`${year}-${String(month).padStart(2, '0')}`]

    const dateRanges = monthsParam.map((ym) => {
      const [y, m] = ym.split('-').map(Number)
      return {
        date: {
          $gte: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)),
          $lte: new Date(Date.UTC(y, m, 0, 23, 59, 59, 999)),
        },
      }
    })

    // Support multiple driverIds (comma-separated) or single driverId
    const requestedDriverIds = req.query.driverIds
      ? String(req.query.driverIds)
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean)
      : req.query.driverId
        ? [String(req.query.driverId).trim()]
        : null

    let allowedDriverIds = null
    if (req.user.role === 'driver') {
      allowedDriverIds = [req.user.id]
    } else if (req.user.role === 'user' || req.user.role === 'worker') {
      const supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
      const drivers = await Driver.find({ supervisor: supervisorId }).select('_id')
      allowedDriverIds = drivers.map((d) => d._id.toString())
      if (allowedDriverIds.length === 0) {
        return res.status(200).json({ month, year, months: monthsParam, data: [] })
      }
      if (requestedDriverIds && requestedDriverIds.some((id) => !allowedDriverIds.includes(id))) {
        return res
          .status(403)
          .json({ success: false, message: 'Unauthorized access to one or more drivers' })
      }
    } else if (req.user.role !== 'superadmin') {
      return res.status(403).json({ success: false, message: 'Unauthorized access' })
    }

    const driverFilter =
      requestedDriverIds && requestedDriverIds.length > 0 ? requestedDriverIds : allowedDriverIds

    const expenseMatch = dateRanges.length === 1 ? { ...dateRanges[0] } : { $or: dateRanges }
    const builtyMatch = dateRanges.length === 1 ? { ...dateRanges[0] } : { $or: dateRanges }

    if (driverFilter) {
      const mongoose = require('mongoose')
      const objectIds = driverFilter.map((id) => new mongoose.Types.ObjectId(id))
      expenseMatch.driverId = { $in: objectIds }
      builtyMatch.driverId = { $in: objectIds }
    }

    const [expenses, builtys] = await Promise.all([
      DriverExpense.find(expenseMatch).lean(),
      Builty.find(builtyMatch).lean(),
    ])

    const allBuiltyIds = builtys.map((b) => b._id)
    const linkedTrips =
      allBuiltyIds.length > 0
        ? await Trip.find({
            $or: [{ builtyId: { $in: allBuiltyIds } }, { builtyIds: { $in: allBuiltyIds } }],
          })
            .select('_id builtyId builtyIds currentBhattaDays totalBhattaDays')
            .lean()
        : []

    const tripByBuiltyMap = new Map()
    for (const t of linkedTrips) {
      if (t.builtyId) tripByBuiltyMap.set(String(t.builtyId), t)
      if (Array.isArray(t.builtyIds)) {
        for (const bId of t.builtyIds) {
          tripByBuiltyMap.set(String(bId), t)
        }
      }
    }

    // 1. Aggregate DriverExpense per driver & per driver+month
    const expenseByDriver = new Map()
    const expenseByDriverMonth = new Map()
    for (const exp of expenses) {
      const dId = exp.driverId ? String(exp.driverId) : null
      if (!dId) continue
      if (!expenseByDriver.has(dId)) {
        expenseByDriver.set(dId, {
          totalExpenseAmount: 0,
          totalExpenseEntries: 0,
          expenseBhattaDays: 0,
          byExpenseType: {},
          byPaymentMode: {},
        })
      }
      const entry = expenseByDriver.get(dId)
      const amt = Number(exp.amount || 0)
      entry.totalExpenseAmount += amt
      entry.totalExpenseEntries += 1
      entry.expenseBhattaDays += Number(exp.bhattaDay || 0)

      const ym = exp.date ? new Date(exp.date).toISOString().slice(0, 7) : 'Unknown'
      if (!expenseByDriverMonth.has(dId)) expenseByDriverMonth.set(dId, new Map())
      const dMonths = expenseByDriverMonth.get(dId)
      if (!dMonths.has(ym)) dMonths.set(ym, { totalExpenseAmount: 0, totalExpenseEntries: 0 })
      dMonths.get(ym).totalExpenseAmount += amt
      dMonths.get(ym).totalExpenseEntries += 1

      const typeKey = exp.shopName || 'Other'
      if (!entry.byExpenseType[typeKey]) entry.byExpenseType[typeKey] = { amount: 0, count: 0 }
      entry.byExpenseType[typeKey].amount += amt
      entry.byExpenseType[typeKey].count += 1

      const modeKey = exp.paymentMode || 'Unknown'
      if (!entry.byPaymentMode[modeKey]) entry.byPaymentMode[modeKey] = { amount: 0, count: 0 }
      entry.byPaymentMode[modeKey].amount += amt
      entry.byPaymentMode[modeKey].count += 1
    }

    // 2. Group Builtys by driverId -> tripId (matching TripBuiltyReport.jsx logic)
    const tripsByDriver = new Map()
    for (const b of builtys) {
      const dId = b.driverId ? String(b.driverId) : null
      if (!dId) continue
      if (!tripsByDriver.has(dId)) tripsByDriver.set(dId, new Map())
      const linkedTrip = tripByBuiltyMap.get(String(b._id))
      const tripKey = linkedTrip?._id ? String(linkedTrip._id) : b.tripId ? String(b.tripId) : `no-trip-${b._id}`
      const driverTrips = tripsByDriver.get(dId)
      if (!driverTrips.has(tripKey)) driverTrips.set(tripKey, [])
      driverTrips.get(tripKey).push(b)
    }

    const computeLegMetrics = (builty) => {
      const rateType = builty.transportRateType || 'fixed'
      let divisor = 1000
      if (rateType === 'per_quintal') divisor = 100
      else if (rateType === 'per_kg') divisor = 1

      const loadingLoaded = Number(builty.loadingLoadedWeight || 0)
      const loadingEmpty = Number(builty.loadingEmptyWeight || 0)
      const despatchNetKg = Number(
        builty.loadingMaterialWeight || Math.max(0, loadingLoaded - loadingEmpty),
      )
      const despatchNet = despatchNetKg / divisor

      const deliveryLoaded = Number(builty.deliveryLoadedWeight || 0)
      const deliveryEmpty = Number(builty.deliveryEmptyWeight || 0)
      const deliveryNetKg = Number(
        builty.deliveryMaterialWeight || Math.max(0, deliveryLoaded - deliveryEmpty),
      )
      const deliveryNet = deliveryNetKg / divisor

      const actualLoss = Math.max(0, despatchNet - deliveryNet)
      const shortAllow = Number(builty.discountWeight || 0) / divisor
      const shortWt = Math.max(0, actualLoss - shortAllow)
      const greenRate = Number(builty.shortageDeductionRate || 0)
      const shortagePenalty = shortWt * greenRate

      const rateNum = Number(builty.transportRateAmount || 0)
      const despatchBhada = Number(
        builty.fareAmount || (rateNum && despatchNet ? rateNum * despatchNet : 0),
      )
      const unloadedBhada = Math.max(0, despatchBhada - shortagePenalty)

      return { despatchBhada, unloadedBhada, shortagePenalty, shortWt }
    }

    const builtyByDriver = new Map()
    for (const [dId, driverTrips] of tripsByDriver.entries()) {
      let totalTrips = 0
      let totalBuiltys = 0
      const expenseByBuiltyMap = new Map()
    for (const e of expenses) {
      if (e.builtyId) {
        const bKey = String(e.builtyId)
        expenseByBuiltyMap.set(bKey, (expenseByBuiltyMap.get(bKey) || 0) + Number(e.amount || 0))
      }
    }

    let totalCommission = 0
      let totalShortageAmount = 0
      let totalShortageWeight = 0
      let totalBhattaDays = 0
      let totalBhattaAmount = 0

      for (const [tripKey, tripBuiltys] of driverTrips.entries()) {
        if (!tripKey.startsWith('no-trip-')) totalTrips += 1
        totalBuiltys += tripBuiltys.length

        let tripUnloadedBhada = 0
        for (const b of tripBuiltys) {
          const leg = computeLegMetrics(b)
          tripUnloadedBhada += leg.unloadedBhada
          totalShortageAmount += leg.shortagePenalty
          totalShortageWeight += leg.shortWt
        }

        const first = tripBuiltys[0]
        const linkedTrip = tripByBuiltyMap.get(String(first?._id))
        const tripDaysNum = Number(
          linkedTrip?.currentBhattaDays ??
            linkedTrip?.totalBhattaDays ??
            first?.totalBhattaDays ??
            first?.bhattaDays ??
            1,
        )
        const bhattaRate = Number(first?.driverBhatta || first?.driverBhattaRate || 0)
        totalBhattaDays += tripDaysNum
        totalBhattaAmount += tripDaysNum * bhattaRate

        const commPct = Number(first?.driverCommissionPercentage || 10)
        const tripCommission =
          first?.driverCommissionType === 'percentage'
            ? (tripUnloadedBhada * commPct) / 100
            : Number(first?.driverCommissionAmount || tripUnloadedBhada * 0.1)
        totalCommission += tripCommission
      }

      builtyByDriver.set(dId, {
        totalTrips,
        totalBuiltys,
        totalCommission: Math.round(totalCommission),
        totalShortageAmount: Math.round(totalShortageAmount),
        totalShortageWeight: Number(totalShortageWeight.toFixed(3)),
        totalBhattaDays,
        totalBhattaAmount: Math.round(totalBhattaAmount),
      })
    }

    // 3. Merge both maps & attach Driver info
    const allDriverIds = Array.from(
      new Set([...(requestedDriverIds || []), ...expenseByDriver.keys(), ...builtyByDriver.keys()]),
    )
    const driverDocs =
      allDriverIds.length > 0
        ? await Driver.find({ _id: { $in: allDriverIds } })
            .select('name contactNumber currentVehicleName')
            .lean()
        : []
    const driverMap = new Map(driverDocs.map((d) => [String(d._id), d]))

    const report = allDriverIds.map((dId) => {
      const drv = driverMap.get(dId) || {}
      const exp = expenseByDriver.get(dId) || {
        totalExpenseAmount: 0,
        totalExpenseEntries: 0,
        expenseBhattaDays: 0,
        byExpenseType: {},
        byPaymentMode: {},
      }
      const blt = builtyByDriver.get(dId) || {
        totalTrips: 0,
        totalBuiltys: 0,
        totalCommission: 0,
        totalShortageAmount: 0,
        totalShortageWeight: 0,
        totalBhattaDays: 0,
        totalBhattaAmount: 0,
      }

      const dMonthsExp = expenseByDriverMonth.get(dId) || new Map()
      const monthlyBreakdown = monthsParam.map((ym) => {
        const mExp = dMonthsExp.get(ym) || { totalExpenseAmount: 0, totalExpenseEntries: 0 }
        const mBuiltys = builtys.filter(
          (b) =>
            String(b.driverId) === dId &&
            b.date &&
            new Date(b.date).toISOString().slice(0, 7) === ym,
        )
        const mTrips = new Map()
        for (const b of mBuiltys) {
          const linkedTrip = tripByBuiltyMap.get(String(b._id))
          const tKey = linkedTrip?._id ? String(linkedTrip._id) : b.tripId ? String(b.tripId) : `no-trip-${b._id}`
          if (!mTrips.has(tKey)) mTrips.set(tKey, [])
          mTrips.get(tKey).push(b)
        }
        let mTotalTrips = 0
        let mTotalBuiltys = mBuiltys.length
        let mTotalCommission = 0
        let mTotalShortage = 0
        let mTotalBhattaDays = 0
        let mTotalBhattaAmount = 0
        for (const [tKey, tBuiltys] of mTrips.entries()) {
          if (!tKey.startsWith('no-trip-')) mTotalTrips += 1
          let tUnloaded = 0
          for (const b of tBuiltys) {
            const leg = computeLegMetrics(b)
            tUnloaded += leg.unloadedBhada
            mTotalShortage += leg.shortagePenalty
          }
          const first = tBuiltys[0]
          const linkedTrip = tripByBuiltyMap.get(String(first?._id))
          const days = Number(
            linkedTrip?.currentBhattaDays ??
              linkedTrip?.totalBhattaDays ??
              first?.totalBhattaDays ??
              first?.bhattaDays ??
              1,
          )
          const rate = Number(first?.driverBhatta || first?.driverBhattaRate || 0)
          mTotalBhattaDays += days
          mTotalBhattaAmount += days * rate
          const pct = Number(first?.driverCommissionPercentage || 10)
          mTotalCommission +=
            first?.driverCommissionType === 'percentage'
              ? (tUnloaded * pct) / 100
              : Number(first?.driverCommissionAmount || tUnloaded * 0.1)
        }
        return {
          month: ym,
          totalTrips: mTotalTrips,
          totalBuiltys: mTotalBuiltys,
          totalCommission: Math.round(mTotalCommission),
          totalShortageAmount: Math.round(mTotalShortage),
          totalBhattaDays: mTotalBhattaDays,
          totalBhattaAmount: Math.round(mTotalBhattaAmount),
          totalExpenseEntries: mExp.totalExpenseEntries,
          totalExpenseAmount: mExp.totalExpenseAmount,
        }
      })

      return {
        driverId: dId,
        driverName: drv.name || 'Unknown',
        contactNumber: drv.contactNumber || '',
        currentVehicleName: drv.currentVehicleName || 'N/A',
        ...exp,
        ...blt,
        monthlyBreakdown,
      }
    })

    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined
    if (hasPagination) {
      const page = Math.max(1, parseInt(req.query.page, 10) || 1)
      const limit = Math.max(1, parseInt(req.query.limit, 10) || 10)
      const total = report.length
      const totalPages = Math.max(1, Math.ceil(total / limit))
      const paginatedData = report.slice((page - 1) * limit, page * limit)
      return res
        .status(200)
        .json({ month, year, data: paginatedData, total, page, limit, totalPages })
    }

    return res.status(200).json({ month, year, data: report })
  } catch (error) {
    return res
      .status(500)
      .json({ message: 'Error generating monthly driver report', error: error.message })
  }
}

exports.getMonthlyDriverDetailReport = async (req, res) => {
  try {
    const { driverId } = req.params
    if (!driverId) {
      return res.status(400).json({ message: 'Driver ID is required' })
    }

    if (req.user.role === 'driver' && String(req.user.id) !== String(driverId)) {
      return res.status(403).json({ success: false, message: 'Unauthorized access' })
    } else if (req.user.role === 'user' || req.user.role === 'worker') {
      const supervisorId = req.user.role === 'worker' ? req.user.supervisor : req.user.id
      const drvCheck = await Driver.findOne({ _id: driverId, supervisor: supervisorId }).select('_id').lean()
      if (!drvCheck) {
        return res.status(403).json({ success: false, message: 'Unauthorized access to this driver' })
      }
    } else if (req.user.role !== 'superadmin') {
      return res.status(403).json({ success: false, message: 'Unauthorized access' })
    }

    const now = new Date()
    const defaultYm = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
    const monthsParam = req.query.months
      ? String(req.query.months).split(',').map((m) => m.trim()).filter(Boolean)
      : [defaultYm]

    const dateRanges = monthsParam.map((ym) => {
      const [y, m] = ym.split('-').map(Number)
      return {
        date: {
          $gte: new Date(Date.UTC(y, m - 1, 1, 0, 0, 0, 0)),
          $lte: new Date(Date.UTC(y, m, 0, 23, 59, 59, 999)),
        },
      }
    })

    const mongoose = require('mongoose')
    const driverObjId = new mongoose.Types.ObjectId(driverId)
    const dateCond = dateRanges.length === 1 ? dateRanges[0].date : undefined
    const expenseMatch = dateRanges.length === 1
      ? { driverId: driverObjId, date: dateCond }
      : { driverId: driverObjId, $or: dateRanges }
    const builtyMatch = dateRanges.length === 1
      ? { driverId: driverObjId, date: dateCond }
      : { driverId: driverObjId, $or: dateRanges }

    const [driverDoc, expenses, builtys] = await Promise.all([
      Driver.findById(driverId).select('name contactNumber currentVehicleName').populate('deviceId', 'vehicleNumber').lean(),
      DriverExpense.find(expenseMatch).sort({ date: -1 }).lean(),
      Builty.find(builtyMatch).sort({ date: -1 }).lean(),
    ])

    const allBuiltyIds = builtys.map((b) => b._id)
    const linkedTrips =
      allBuiltyIds.length > 0
        ? await Trip.find({
            $or: [{ builtyId: { $in: allBuiltyIds } }, { builtyIds: { $in: allBuiltyIds } }],
          })
            .select('_id tripId builtyId builtyIds currentBhattaDays totalBhattaDays')
            .lean()
        : []

    const tripByBuiltyMap = new Map()
    for (const t of linkedTrips) {
      if (t.builtyId) tripByBuiltyMap.set(String(t.builtyId), t)
      if (Array.isArray(t.builtyIds)) {
        for (const bId of t.builtyIds) {
          tripByBuiltyMap.set(String(bId), t)
        }
      }
    }

    const computeLeg = (builty) => {
      const rateType = builty.transportRateType || 'fixed'
      let divisor = 1000
      if (rateType === 'per_quintal') divisor = 100
      else if (rateType === 'per_kg') divisor = 1

      const loadingLoaded = Number(builty.loadingLoadedWeight || 0)
      const loadingEmpty = Number(builty.loadingEmptyWeight || 0)
      const despatchNetKg = Number(builty.loadingMaterialWeight || Math.max(0, loadingLoaded - loadingEmpty))
      const despatchNet = despatchNetKg / divisor

      const deliveryLoaded = Number(builty.deliveryLoadedWeight || 0)
      const deliveryEmpty = Number(builty.deliveryEmptyWeight || 0)
      const deliveryNetKg = Number(builty.deliveryMaterialWeight || Math.max(0, deliveryLoaded - deliveryEmpty))
      const deliveryNet = deliveryNetKg / divisor

      const actualLoss = Math.max(0, despatchNet - deliveryNet)
      const shortAllow = Number(builty.discountWeight || 0) / divisor
      const shortWt = Math.max(0, actualLoss - shortAllow)
      const greenRate = Number(builty.shortageDeductionRate || 0)
      const shortagePenalty = shortWt * greenRate

      const rateNum = Number(builty.transportRateAmount || 0)
      const despatchBhada = Number(builty.fareAmount || (rateNum && despatchNet ? rateNum * despatchNet : 0))
      const unloadedBhada = Math.max(0, despatchBhada - shortagePenalty)

      return { despatchBhada, unloadedBhada, shortagePenalty, shortWt }
    }

    // Group builtys by trip to compute exact trip-level bhatta/helper/commission, then attach to each builty row
    const tripGroups = new Map()
    for (const b of builtys) {
      const linkedTrip = tripByBuiltyMap.get(String(b._id))
      const tKey = linkedTrip?._id ? String(linkedTrip._id) : b.tripId ? String(b.tripId) : `no-trip-${b._id}`
      if (!tripGroups.has(tKey)) tripGroups.set(tKey, [])
      tripGroups.get(tKey).push(b)
    }

    const expenseByBuiltyMap = new Map()
    for (const e of expenses) {
      if (e.builtyId) {
        const bKey = String(e.builtyId)
        expenseByBuiltyMap.set(bKey, (expenseByBuiltyMap.get(bKey) || 0) + Number(e.amount || 0))
      }
    }

    let totalCommission = 0
    let totalShortageAmount = 0
    let totalBhattaDays = 0
    let totalBhattaAmount = 0
    let totalHelperAmount = 0

    const builtyDetails = []

    for (const [, tripBuiltys] of tripGroups.entries()) {
      const first = tripBuiltys[0]
      const linkedTrip = tripByBuiltyMap.get(String(first?._id))
      const tripDaysNum = Number(
        linkedTrip?.currentBhattaDays ??
          linkedTrip?.totalBhattaDays ??
          first?.totalBhattaDays ??
          first?.bhattaDays ??
          1,
      )
      const bhattaRate = Number(first?.driverBhatta || first?.driverBhattaRate || 0)
      const helperRate = Number(first?.helperAmount || first?.helperBhattaRate || 0)
      const tripBhattaAmt = tripDaysNum * bhattaRate
      const tripHelperAmt = tripDaysNum * helperRate

      totalBhattaDays += tripDaysNum
      totalBhattaAmount += tripBhattaAmt
      totalHelperAmount += tripHelperAmt

      const pct = Number(first?.driverCommissionPercentage || 10)

      tripBuiltys.forEach((b, idx) => {
        const leg = computeLeg(b)
        const builtyComm =
          first?.driverCommissionType === 'percentage'
            ? (leg.unloadedBhada * pct) / 100
            : idx === 0
              ? Number(first?.driverCommissionAmount || leg.unloadedBhada * 0.1)
              : (leg.unloadedBhada * pct) / 100

        totalCommission += builtyComm
        totalShortageAmount += leg.shortagePenalty

        builtyDetails.push({
          _id: b._id,
          tpNo: b.tpNo || '-',
          docNo: b.docNo || '-',
          date: b.date,
          month: b.date ? new Date(b.date).toISOString().slice(0, 7) : '',
          vehicleNumber: b.vehicleNumber || 'N/A',
          pickupLocation: b.pickupLocation || '-',
          destinationLocation: b.destinationLocation || '-',
          status: b.status || '-',
          deliveryStatus: b.deliveryStatus || '-',
          tripId: linkedTrip?._id || b.tripId || null,
          tripCode: linkedTrip?.tripId || '-',
          despatchBhada: Math.round(leg.despatchBhada),
          unloadedBhada: Math.round(leg.unloadedBhada),
          commission: Math.round(builtyComm),
          shortageAmount: Math.round(leg.shortagePenalty),
          shortageWeight: Number(leg.shortWt.toFixed(3)),
          bhattaDays: idx === 0 ? tripDaysNum : 0,
          bhattaAmount: idx === 0 ? Math.round(tripBhattaAmt) : 0,
          helperAmount: idx === 0 ? Math.round(tripHelperAmt) : 0,
          driverExpense: Math.round(expenseByBuiltyMap.get(String(b._id)) || 0),
        })
      })
    }

    builtyDetails.sort((a, b) => new Date(b.date) - new Date(a.date))

    const totalExpenseAmount = expenses.reduce((s, e) => s + Number(e.amount || 0), 0)
    const expenseDetails = expenses.map((e) => ({
      _id: e._id,
      date: e.date,
      month: e.date ? new Date(e.date).toISOString().slice(0, 7) : '',
      shopName: e.shopName || 'Other',
      location: e.location || '-',
      description: e.description || '-',
      paymentMode: e.paymentMode || 'Unknown',
      amount: Number(e.amount || 0),
      bhattaDay: Number(e.bhattaDay || 0),
      billImg: e.billImg || null,
    }))

    const roundedCommission = Math.round(totalCommission)
    const roundedBhatta = Math.round(totalBhattaAmount)
    const roundedShortage = Math.round(totalShortageAmount)
    const roundedHelper = Math.round(totalHelperAmount)
    const netEarning = roundedCommission + roundedBhatta - roundedShortage

    return res.status(200).json({
      driver: {
        driverId,
        driverName: driverDoc?.name || 'Unknown',
        contactNumber: driverDoc?.contactNumber || '',
        vehicleNumber: driverDoc?.deviceId?.vehicleNumber || driverDoc?.currentVehicleName || 'N/A',
      },
      months: monthsParam,
      summary: {
        totalBuiltys: builtyDetails.length,
        totalCommission: roundedCommission,
        totalBhattaDays,
        totalBhattaAmount: roundedBhatta,
        totalHelperAmount: roundedHelper,
        totalShortageAmount: roundedShortage,
        totalExpenseEntries: expenseDetails.length,
        totalExpenseAmount: Math.round(totalExpenseAmount),
        netEarning,
      },
      builtys: builtyDetails,
      expenses: expenseDetails,
    })
  } catch (error) {
    return res
      .status(500)
      .json({ message: 'Error generating detailed driver report', error: error.message })
  }
}
