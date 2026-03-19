import express from "express";
import { getAdminProfile, loginAdmin } from "../controllers/adminController.js";
import { authAdmin } from "../middleware/authAdmin.js";

const router = express.Router();

router.post("/login", loginAdmin);
router.get("/profile", authAdmin, getAdminProfile);

export default router;
