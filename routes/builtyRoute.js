const express = require("express");
const router = express.Router();

const builtyController = require("../controller/builtyController");
const driverSavingController = require("../controller/driverSavingController");
const { authenticateToken } = require("../middleware/authMiddleware");
const upload = require("../middleware/upload");

router.post("/", authenticateToken, builtyController.createBuilty);
router.get("/", authenticateToken, builtyController.getBuiltys);
router.get("/tp-dropdown", authenticateToken, builtyController.getMiniBuiltysRollWise);
router.get("/ledger/:id", authenticateToken, builtyController.getLedgerBuiltyById);
router.get("/driver-savings", authenticateToken, driverSavingController.getDriverSavingsPerBuilty);
router.get("/driver-savings/:id", authenticateToken, driverSavingController.getDriverSavingByBuiltyId);


router.get("/driver/list", authenticateToken, builtyController.getDriverBuiltys);
router.get("/:id", authenticateToken, builtyController.getBuiltyById);
router.get("/get-by-trip/:tripId", authenticateToken, builtyController.getBuiltysByTripId);
router.put("/update/:id", authenticateToken, builtyController.updateBuilty);
router.put("/dispatch/:id", authenticateToken, upload.single("loadingKataPauti"), builtyController.dispatchBuilty);
router.put("/complete/:id", authenticateToken, upload.single("unloadingKataPauti"), builtyController.completeBuilty);

router.put("/cancel/:id", authenticateToken, builtyController.cancelBuilty);

module.exports = router;