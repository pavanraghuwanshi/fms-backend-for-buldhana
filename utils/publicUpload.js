const fs = require("fs");
const path = require("path");

/**
 * Save an uploaded multer memory file to public/uploads/<subdir> and return its public URL.
 */
function savePublicUpload(file, req, subdir = "builty/kata-pauti") {
  if (!file || !file.buffer) return null;

  const cleanSubdir = String(subdir || "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.\./g, "");
  const targetDir = path.join(process.cwd(), "public", "uploads", cleanSubdir);

  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }

  const safeOriginalName = String(file.originalname || "file")
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9._-]/g, "");
  const savedFileName = `${Date.now()}-${safeOriginalName || "document"}`;
  const physicalPath = path.join(targetDir, savedFileName);

  fs.writeFileSync(physicalPath, file.buffer);

  const rawBaseUrl =
    process.env.PUBLIC_BACKEND_URL ||
    process.env.BACKEND_URL ||
    process.env.API_URL ||
    `${req.headers["x-forwarded-proto"] || req.protocol}://${
      req.headers["x-forwarded-host"] || req.get("host")
    }`;
  const baseUrl = String(rawBaseUrl || "").replace(/\/+$/, "");
  const relativePath = `/uploads/${cleanSubdir}/${savedFileName}`;

  return {
    fileName: savedFileName,
    relativePath,
    baseUrl,
    url: `${baseUrl}${relativePath}`,
  };
}

module.exports = { savePublicUpload };
