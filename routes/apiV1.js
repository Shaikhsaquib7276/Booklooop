const express = require("express");
const mongoose = require("mongoose");
const crypto = require("crypto");
const multer = require("multer");
const router = express.Router();

const User = require("../models/user");
const Book = require("../models/Book");
const AcademicBook = require("../models/AcademicBook");
const MobileRefreshToken = require("../models/MobileRefreshToken");
const Reservation = require("../models/Reservation");
const BookExchange = require("../models/BookExchange");
const Notification = require("../models/Notification");
const Order = require("../models/Order");
const BookRequest = require("../models/BookRequest");
const StudentBook = require("../models/StudentBook");
const { storage } = require("../cloudConfig/cloudinary");
const { userSchema, bookSchema } = require("../schemas");
const { verifyFirebasePhoneToken } = require("../controller/authController");
const { buildAcademicContextFilter, matchAcademicSubjectPair } = require("../utils/academicMatcher");
const { signAccessToken, verifyAccessToken, hashRefreshToken } = require("../utils/mobileToken");
const paymentController = require("../controller/paymentController");

const REFRESH_TOKEN_DAYS = 30;
const allowedConditions = ["New", "Like New", "Good", "Fair", "Poor"];
const allowedRadii = [1, 5, 10, 20, 50];

const upload = multer({
    storage,
    limits: { files: 8, fileSize: 5 * 1024 * 1024 },
    fileFilter: (req, file, callback) => {
        const allowedTypes = ["image/jpeg", "image/png", "image/webp"];
        if (allowedTypes.includes(file.mimetype)) return callback(null, true);
        callback(new Error("Only JPG, PNG, and WebP images are allowed."));
    }
});

const clean = value => String(value ?? "").trim();
const escapeRegex = value => String(value ?? "").replace(/[.*+?^$()|[\]\\]/g, "\\$&");

function publicUser(user) {
    if (!user) return null;
    return {
        id: String(user._id),
        username: user.username,
        email: user.email,
        phone: user.phone || "",
        city: user.city || "",
        college: user.college || "",
        degree: user.degree || "",
        course: user.course || "",
        academicYear: user.academicYear || "",
        year: user.year || null,
        semester: user.semester || null,
        academicSubjects: Array.isArray(user.academicSubjects) ? user.academicSubjects : [],
        accountType: user.accountType || "student",
        shopName: user.shopName || "",
        shopAddress: user.shopAddress || "",
        role: user.role || "user",
        profileImageUrl: user.profileImage?.url || ""
    };
}

function imageUrl(url) {
    const value = clean(url);
    if (!value) return "https://booklooop.onrender.com/book.jpg";
    if (/^https?:\/\//i.test(value)) return value;
    return "https://booklooop.onrender.com" + (value.startsWith("/") ? value : "/" + value);
}

function publicBook(book) {
    const owner = book.owner && typeof book.owner === "object" ? book.owner : null;
    const image = book.image?.url || book.images?.[0]?.url || "/book.jpg";
    return {
        id: String(book._id),
        title: book.title,
        author: book.author,
        description: book.description || "",
        price: Number(book.price) || 0,
        condition: book.condition || "Good",
        category: book.category || "Other",
        status: book.status || "Available",
        stock: Number.isFinite(Number(book.stock)) ? Number(book.stock) : 1,
        sellerType: book.sellerType || owner?.accountType || "student",
        imageUrl: imageUrl(image),
        images: (book.images || []).map(item => ({ url: imageUrl(item.url) })),
        addressLine: book.addressLine || "",
        location: book.location?.coordinates?.length === 2
            ? { latitude: book.location.coordinates[1], longitude: book.location.coordinates[0] }
            : null,
        academicBook: book.academicBook && typeof book.academicBook === "object" ? {
            id: String(book.academicBook._id),
            subject: book.academicBook.subject || "",
            subjectCode: book.academicBook.subjectCode || "",
            semester: book.academicBook.semester || null
        } : null,
        seller: owner ? {
            id: String(owner._id),
            username: owner.username || "",
            city: owner.city || "",
            college: owner.college || "",
            accountType: owner.accountType || "student",
            shopName: owner.shopName || ""
        } : null,
        createdAt: book.createdAt || null
    };
}

function asyncRoute(handler) {
    return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function requireMobileAuth(req, res, next) {
    const header = String(req.headers.authorization || "");
    const match = header.match(/^Bearer\s+(.+)$/i);
    const payload = match ? verifyAccessToken(match[1]) : null;
    if (!payload) {
        return res.status(401).json({ success: false, message: "Your session has expired. Please sign in again." });
    }

    return User.findById(payload.sub).then(user => {
        if (!user || user.isActive === false) {
            return res.status(401).json({ success: false, message: "This account is unavailable. Please sign in again." });
        }
        req.user = user;
        next();
    }).catch(next);
}

async function issueTokens(user) {
    const refreshToken = crypto.randomBytes(48).toString("base64url");
    await MobileRefreshToken.create({
        user: user._id,
        tokenHash: hashRefreshToken(refreshToken),
        expiresAt: new Date(Date.now() + REFRESH_TOKEN_DAYS * 24 * 60 * 60 * 1000)
    });
    return {
        accessToken: signAccessToken(user._id),
        refreshToken,
        tokenType: "Bearer",
        expiresIn: 3600
    };
}

function availableBookFilter() {
    return {
        $and: [
            { $or: [{ status: "Available" }, { status: { $exists: false } }] },
            { $or: [{ stock: { $gt: 0 } }, { stock: { $exists: false } }] }
        ]
    };
}

function haversineKm(lat1, lng1, lat2, lng2) {
    const toRad = value => value * Math.PI / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

router.get("/health", (req, res) => {
    res.json({ success: true, service: "BookLoop API", version: "v1", status: "ok" });
});

// Mobile registration preserves BookLoop's existing Firebase phone-OTP requirement.
router.post("/auth/register", asyncRoute(async (req, res) => {
    const { error, value } = userSchema.validate(req.body, { abortEarly: true, convert: true });
    if (error) return res.status(400).json({ success: false, message: error.details[0].message });

    const idToken = clean(req.body.idToken);
    const phone = clean(req.body.phone);
    if (!idToken || !phone) {
        return res.status(400).json({ success: false, message: "Verify your phone number with OTP before creating an account." });
    }

    let verifiedPhone;
    try {
        verifiedPhone = await verifyFirebasePhoneToken(idToken, phone);
    } catch (error) {
        return res.status(400).json({ success: false, message: error.message || "Phone verification failed." });
    }

    const username = clean(value.username);
    const email = clean(value.email).toLowerCase();
    const accountType = value.accountType === "shop" ? "shop" : "student";
    const duplicate = await User.findOne({ $or: [{ username }, { email }] }).select("_id");
    if (duplicate) return res.status(409).json({ success: false, message: "Username or email is already registered." });

    const user = new User({
        username,
        email,
        phone: verifiedPhone,
        city: clean(value.city),
        college: clean(value.college),
        accountType,
        degree: accountType === "student" ? clean(value.degree) : undefined,
        course: accountType === "student" ? clean(value.course) : undefined,
        academicYear: accountType === "student" ? clean(value.academicYear) : undefined,
        year: accountType === "student" ? Number(value.year) : undefined,
        semester: accountType === "student" ? Number(value.semester) : undefined,
        shopName: accountType === "shop" ? clean(value.shopName) : undefined,
        shopAddress: accountType === "shop" ? clean(value.shopAddress) : undefined
    });

    if (accountType === "shop") {
        const lat = Number(value.shopLatitude);
        const lng = Number(value.shopLongitude);
        if (!user.shopName || !user.shopAddress || !Number.isFinite(lat) || !Number.isFinite(lng) ||
            Math.abs(lat) > 90 || Math.abs(lng) > 180) {
            return res.status(400).json({ success: false, message: "Bookshops need a name, address and valid map coordinates." });
        }
        user.shopLocation = { type: "Point", coordinates: [lng, lat] };
    }

    const registeredUser = await User.register(user, value.password);
    const tokens = await issueTokens(registeredUser);
    return res.status(201).json({ success: true, data: { user: publicUser(registeredUser), ...tokens } });
}));

router.post("/auth/login", asyncRoute(async (req, res) => {
    const identifier = clean(req.body.username || req.body.email);
    const password = String(req.body.password || "");
    if (!identifier || !password) {
        return res.status(400).json({ success: false, message: "Enter your username/email and password." });
    }

    let username = identifier;
    if (identifier.includes("@")) {
        const account = await User.findOne({ email: identifier.toLowerCase() }).select("username");
        if (!account) return res.status(401).json({ success: false, message: "Incorrect username/email or password." });
        username = account.username;
    }

    const result = await new Promise(resolve => {
        User.authenticate()(username, password, (error, user) => resolve({ error, user }));
    });
    if (result.error || !result.user || result.user.isActive === false) {
        return res.status(401).json({ success: false, message: "Incorrect username/email or password." });
    }

    const tokens = await issueTokens(result.user);
    return res.json({ success: true, data: { user: publicUser(result.user), ...tokens } });
}));

router.post("/auth/refresh", asyncRoute(async (req, res) => {
    const refreshToken = clean(req.body.refreshToken);
    if (!refreshToken) return res.status(400).json({ success: false, message: "Refresh token is required." });

    const tokenHash = hashRefreshToken(refreshToken);
    const record = await MobileRefreshToken.findOne({
        tokenHash,
        expiresAt: { $gt: new Date() }
    }).populate("user");

    if (!record || !record.user || record.user.isActive === false) {
        return res.status(401).json({ success: false, message: "Refresh token is invalid or expired." });
    }

    await MobileRefreshToken.deleteOne({ _id: record._id });
    const tokens = await issueTokens(record.user);
    return res.json({ success: true, data: { user: publicUser(record.user), ...tokens } });
}));

router.post("/auth/logout", asyncRoute(async (req, res) => {
    const refreshToken = clean(req.body.refreshToken);
    if (refreshToken) {
        await MobileRefreshToken.deleteOne({ tokenHash: hashRefreshToken(refreshToken) });
    }
    return res.json({ success: true, message: "Signed out successfully." });
}));

router.get("/auth/me", requireMobileAuth, (req, res) => {
    res.json({ success: true, data: { user: publicUser(req.user) } });
});

router.get("/books/categories", asyncRoute(async (req, res) => {
    const categories = await Book.distinct("category", availableBookFilter());
    res.json({ success: true, data: { categories: categories.filter(Boolean).sort() } });
}));

router.get("/books", asyncRoute(async (req, res) => {
    const q = clean(req.query.q).slice(0, 80);
    const category = clean(req.query.category);
    const condition = clean(req.query.condition);
    const pageValue = Number.parseInt(req.query.page, 10);
    const limitValue = Number.parseInt(req.query.limit, 10);
    const page = Number.isFinite(pageValue) && pageValue > 0 ? Math.min(pageValue, 1000) : 1;
    const limit = Number.isFinite(limitValue) && limitValue > 0 ? Math.min(limitValue, 40) : 20;

    const filter = availableBookFilter();
    if (category && category !== "All") filter.category = category;
    if (allowedConditions.includes(condition)) filter.condition = condition;

    if (q) {
        const regex = new RegExp(escapeRegex(q), "i");
        filter.$or = [{ title: regex }, { author: regex }, { category: regex }, { description: regex }];
    }

    const minPrice = Number(req.query.minPrice);
    const maxPrice = Number(req.query.maxPrice);
    if (clean(req.query.minPrice) && Number.isFinite(minPrice) && minPrice >= 0 ||
        clean(req.query.maxPrice) && Number.isFinite(maxPrice) && maxPrice >= 0) {
        filter.price = {};
        if (clean(req.query.minPrice) && Number.isFinite(minPrice) && minPrice >= 0) filter.price.$gte = minPrice;
        if (clean(req.query.maxPrice) && Number.isFinite(maxPrice) && maxPrice >= 0) filter.price.$lte = maxPrice;
    }

    let sort = { createdAt: -1 };
    if (req.query.sort === "priceLow") sort = { price: 1 };
    if (req.query.sort === "priceHigh") sort = { price: -1 };
    if (req.query.sort === "az") sort = { title: 1 };

    const [documents, total] = await Promise.all([
        Book.find(filter).populate("owner", "username city college accountType shopName").populate("academicBook", "subject subjectCode semester")
            .sort(sort).skip((page - 1) * limit).limit(limit).lean({ getters: true }),
        Book.countDocuments(filter)
    ]);

    res.json({
        success: true,
        data: {
            books: documents.map(publicBook),
            page,
            limit,
            total,
            totalPages: Math.max(1, Math.ceil(total / limit))
        }
    });
}));

router.get("/books/:id", asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) {
        return res.status(400).json({ success: false, message: "Invalid book ID." });
    }
    const book = await Book.findById(req.params.id)
        .populate("owner", "username city college accountType shopName")
        .populate("academicBook", "subject subjectCode semester title")
        .lean({ getters: true });
    if (!book) return res.status(404).json({ success: false, message: "Book not found." });
    res.json({ success: true, data: { book: publicBook(book) } });
}));

router.get("/me/wishlist", requireMobileAuth, asyncRoute(async (req, res) => {
    const user = await User.findById(req.user._id)
        .populate({ path: "wishlist", populate: { path: "owner", select: "username city college accountType shopName" } })
        .lean();
    res.json({ success: true, data: { books: (user?.wishlist || []).map(publicBook) } });
}));

router.put("/me/wishlist/:bookId", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.bookId)) return res.status(400).json({ success: false, message: "Invalid book ID." });
    const book = await Book.findById(req.params.bookId).select("_id");
    if (!book) return res.status(404).json({ success: false, message: "Book not found." });
    await User.updateOne({ _id: req.user._id }, { $addToSet: { wishlist: book._id } });
    res.json({ success: true, message: "Book saved to wishlist." });
}));

router.delete("/me/wishlist/:bookId", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.bookId)) return res.status(400).json({ success: false, message: "Invalid book ID." });
    await User.updateOne({ _id: req.user._id }, { $pull: { wishlist: req.params.bookId } });
    res.json({ success: true, message: "Book removed from wishlist." });
}));

router.get("/me/listings", requireMobileAuth, asyncRoute(async (req, res) => {
    const books = await Book.find({ owner: req.user._id })
        .populate("owner", "username city college accountType shopName")
        .sort({ createdAt: -1 }).lean({ getters: true });
    res.json({ success: true, data: { books: books.map(publicBook) } });
}));

router.post("/books", requireMobileAuth, upload.fields([
    { name: "image", maxCount: 1 },
    { name: "images", maxCount: 8 }
]), asyncRoute(async (req, res) => {
    const { error, value } = bookSchema.validate(req.body, { abortEarly: true, convert: true });
    if (error) return res.status(400).json({ success: false, message: error.details[0].message });

    const latitude = Number(value.latitude);
    const longitude = Number(value.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        return res.status(400).json({ success: false, message: "Enter valid pickup coordinates." });
    }
    if (!allowedConditions.includes(value.condition)) {
        return res.status(400).json({ success: false, message: "Choose a valid book condition." });
    }

    const files = [...(req.files?.images || [])];
    if (req.files?.image?.[0]) files.unshift(req.files.image[0]);
    const sellerType = req.user.accountType === "shop" ? "shop" : "student";
    const book = new Book({
        title: clean(value.title),
        author: clean(value.author),
        description: clean(value.description),
        price: Number(value.price),
        condition: value.condition,
        category: clean(value.category),
        addressLine: clean(value.addressLine),
        owner: req.user._id,
        sellerType,
        stock: sellerType === "shop" ? Math.max(1, Number.parseInt(req.body.stock, 10) || 1) : 1,
        status: "Available",
        location: { type: "Point", coordinates: [longitude, latitude] },
        image: files.length ? { url: files[0].path, filename: files[0].filename } : { url: "/book.jpg" },
        images: files.map(file => ({ url: file.path, filename: file.filename }))
    });
    await book.save();
    const populated = await Book.findById(book._id).populate("owner", "username city college accountType shopName").lean({ getters: true });
    res.status(201).json({ success: true, data: { book: publicBook(populated) } });
}));


router.put("/books/:id", requireMobileAuth, upload.fields([
    { name: "image", maxCount: 1 },
    { name: "images", maxCount: 8 }
]), asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid book ID." });
    const book = await Book.findOne({ _id: req.params.id, owner: req.user._id });
    if (!book) return res.status(404).json({ success: false, message: "Your listing was not found." });
    const { error, value } = bookSchema.validate(req.body, { abortEarly: true, convert: true });
    if (error) return res.status(400).json({ success: false, message: error.details[0].message });
    if (!allowedConditions.includes(value.condition)) return res.status(400).json({ success: false, message: "Choose a valid book condition." });
    const latitude = Number(value.latitude), longitude = Number(value.longitude);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude) || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) {
        return res.status(400).json({ success: false, message: "Enter valid pickup coordinates." });
    }
    for (const key of ["title", "author", "description", "category", "addressLine"]) book[key] = clean(value[key]);
    book.price = Number(value.price);
    book.condition = value.condition;
    book.location = { type: "Point", coordinates: [longitude, latitude] };
    book.sellerType = req.user.accountType === "shop" ? "shop" : "student";
    book.stock = book.sellerType === "shop" ? Math.max(0, Number.parseInt(req.body.stock, 10) || 0) : (book.status === "Sold" ? 0 : 1);
    const files = [...(req.files?.images || [])];
    if (req.files?.image?.[0]) files.unshift(req.files.image[0]);
    if (files.length) {
        book.image = { url: files[0].path, filename: files[0].filename };
        book.images = files.map(file => ({ url: file.path, filename: file.filename }));
    }
    await book.save();
    const updated = await Book.findById(book._id).populate("owner", "username city college accountType shopName").lean({ getters: true });
    res.json({ success: true, data: { book: publicBook(updated) } });
}));

router.delete("/books/:id", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid book ID." });
    const book = await Book.findOne({ _id: req.params.id, owner: req.user._id });
    if (!book) return res.status(404).json({ success: false, message: "Your listing was not found." });
    await BookRequest.updateMany({ matchedBook: book._id, status: "Matched" }, { $set: { status: "Open", matchedBook: null, matchedAt: null } });
    await Book.deleteOne({ _id: book._id });
    await Reservation.deleteMany({ book: book._id });
    res.json({ success: true, message: "Listing deleted successfully." });
}));

router.get("/academic/books", requireMobileAuth, asyncRoute(async (req, res) => {
    const user = req.user;
    if (user.accountType !== "student") return res.status(403).json({ success: false, message: "Academic Finder is available for student accounts." });

    const subjects = Array.isArray(user.academicSubjects)
        ? user.academicSubjects.map(item => ({ subject: clean(item.subject), subjectCode: clean(item.subjectCode) }))
            .filter(item => item.subject && item.subjectCode)
        : [];
    const profileComplete = Boolean(user.college && user.degree && user.course && user.academicYear &&
        Number.isInteger(user.year) && Number.isInteger(user.semester) && subjects.length);

    if (!profileComplete) {
        return res.json({ success: true, data: { profileComplete: false, message: "Complete your college, course, year, semester, and subject details in your profile.", subjects: [] } });
    }

    const academicRows = await AcademicBook.find(buildAcademicContextFilter(user, true))
        .sort({ subject: 1, title: 1 }).lean();
    const matchedRows = academicRows.filter(row => subjects.some(item => matchAcademicSubjectPair(item, row).matched));
    const ids = matchedRows.map(row => row._id);
    const sourceBookIds = matchedRows.map(row => row.sourceBook).filter(Boolean);
    const availability = availableBookFilter();
    const listingOr = [];
    if (ids.length) listingOr.push({ academicBook: { $in: ids } });
    if (sourceBookIds.length) listingOr.push({ _id: { $in: sourceBookIds } });

    const listings = listingOr.length
        ? await Book.find({ ...availability, $or: listingOr })
            .populate("owner", "username city college accountType shopName")
            .sort({ price: 1 }).lean({ getters: true })
        : [];

    const rows = matchedRows.map(row => {
        const rowListings = listings.filter(book =>
            String(book.academicBook || "") === String(row._id) ||
            String(row.sourceBook || "") === String(book._id)
        );
        return {
            id: String(row._id),
            subject: row.subject,
            subjectCode: row.subjectCode || "",
            title: row.title,
            author: row.author || "",
            edition: row.edition || "",
            type: row.type || "Prescribed",
            available: rowListings.length > 0,
            listings: rowListings.map(publicBook)
        };
    });

    res.json({ success: true, data: { profileComplete: true, summary: {
        required: rows.length,
        available: rows.filter(row => row.available).length,
        unavailable: rows.filter(row => !row.available).length
    }, subjects: rows } });
}));

router.get("/nearby-books", asyncRoute(async (req, res) => {
    const lat = Number(req.query.lat);
    const lng = Number(req.query.lng);
    const radiusValue = Number.parseInt(req.query.radius, 10);
    const radius = allowedRadii.includes(radiusValue) ? radiusValue : 10;
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
        req.query.lat === undefined || req.query.lng === undefined) {
        return res.status(400).json({ success: false, message: "Valid latitude and longitude are required. Location permission is only requested when you open Nearby." });
    }

    const filter = {
        ...availableBookFilter(),
        location: {
            $near: {
                $geometry: { type: "Point", coordinates: [lng, lat] },
                $maxDistance: radius * 1000
            }
        }
    };
    const q = clean(req.query.q).slice(0, 80);
    if (q) filter.title = new RegExp(escapeRegex(q), "i");

    const books = await Book.find(filter).populate("owner", "username city college accountType shopName")
        .limit(50).lean({ getters: true });

    res.json({
        success: true,
        data: {
            radiusKm: radius,
            books: books.map(book => {
                const result = publicBook(book);
                const coordinates = book.location?.coordinates || [];
                result.distanceKm = coordinates.length === 2
                    ? Number(haversineKm(lat, lng, coordinates[1], coordinates[0]).toFixed(2))
                    : null;
                return result;
            })
        }
    });
}));

// Reuse the existing server-side verified payment logic. Payment status and prices
// are always checked by BookLoop's backend; the Android client never receives secrets.
router.post("/payments/razorpay/order", requireMobileAuth, paymentController.createOrder);
router.post("/payments/razorpay/verify", requireMobileAuth, paymentController.verifyPayment);


function requireAdmin(req, res, next) {
    if (req.user?.role !== "admin") {
        return res.status(403).json({ success: false, message: "Administrator access is required." });
    }
    next();
}

function publicReservation(item) {
    return {
        id: String(item._id),
        status: item.status,
        createdAt: item.createdAt,
        book: item.book && typeof item.book === "object" ? publicBook(item.book) : String(item.book),
        buyer: item.buyer && typeof item.buyer === "object" ? publicUser(item.buyer) : String(item.buyer),
        seller: item.seller && typeof item.seller === "object" ? publicUser(item.seller) : String(item.seller)
    };
}

router.get("/me/profile", requireMobileAuth, (req, res) => {
    res.json({ success: true, data: { user: publicUser(req.user) } });
});

router.put("/me/profile", requireMobileAuth, asyncRoute(async (req, res) => {
    const allowed = ["username", "email", "phone", "city", "college", "degree", "course", "academicYear", "year", "semester"];
    for (const key of allowed) {
        if (req.body[key] !== undefined) {
            if (typeof req.body[key] !== "string" && !["year", "semester"].includes(key)) {
                return res.status(400).json({ success: false, message: "Invalid profile field: " + key });
            }
        }
    }
    const username = clean(req.body.username ?? req.user.username);
    const email = clean(req.body.email ?? req.user.email).toLowerCase();
    if (username.length < 3 || username.length > 20 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ success: false, message: "Enter a valid username and email." });
    }
    const duplicate = await User.findOne({
        _id: { $ne: req.user._id },
        $or: [{ username }, { email }]
    }).select("_id");
    if (duplicate) return res.status(409).json({ success: false, message: "Username or email is already in use." });

    req.user.username = username;
    req.user.email = email;
    for (const key of ["phone", "city", "college", "degree", "course", "academicYear"]) {
        if (req.body[key] !== undefined) req.user[key] = clean(req.body[key]);
    }
    for (const key of ["year", "semester"]) {
        if (req.body[key] !== undefined) {
            const value = Number(req.body[key]);
            if (!Number.isInteger(value) || value < 1 || value > (key === "year" ? 10 : 20)) {
                return res.status(400).json({ success: false, message: "Invalid " + key + " value." });
            }
            req.user[key] = value;
        }
    }
    if (req.body.academicSubjects !== undefined) {
        if (!Array.isArray(req.body.academicSubjects) || req.body.academicSubjects.length > 30) {
            return res.status(400).json({ success: false, message: "Academic subjects must be an array of at most 30 entries." });
        }
        const pairs = req.body.academicSubjects.map(item => ({
            subject: clean(item?.subject),
            subjectCode: clean(item?.subjectCode)
        }));
        if (pairs.some(item => !item.subject || !item.subjectCode)) {
            return res.status(400).json({ success: false, message: "Every academic subject needs both a name and subject code." });
        }
        req.user.academicSubjects = pairs;
    }
    await req.user.save();
    res.json({ success: true, data: { user: publicUser(req.user) } });
}));

router.post("/reservations", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.body.bookId)) return res.status(400).json({ success: false, message: "Valid book ID is required." });
    const book = await Book.findById(req.body.bookId);
    if (!book) return res.status(404).json({ success: false, message: "Book not found." });
    if (!book.owner || book.owner.equals(req.user._id)) return res.status(400).json({ success: false, message: "You cannot reserve your own book." });
    if (book.status !== "Available" || Number(book.stock ?? 1) < 1) return res.status(409).json({ success: false, message: "This book is no longer available." });
    const existing = await Reservation.findOne({ book: book._id, buyer: req.user._id });
    if (existing) return res.status(409).json({ success: false, message: "You have already requested this book.", data: { reservation: publicReservation(existing) } });
    const reservation = await Reservation.create({ book: book._id, buyer: req.user._id, seller: book.owner });
    res.status(201).json({ success: true, data: { reservation: publicReservation(reservation) } });
}));

router.get("/me/reservations", requireMobileAuth, asyncRoute(async (req, res) => {
    const [sent, received] = await Promise.all([
        Reservation.find({ buyer: req.user._id }).populate("book").populate("buyer").populate("seller").sort({ createdAt: -1 }),
        Reservation.find({ seller: req.user._id }).populate("book").populate("buyer").populate("seller").sort({ createdAt: -1 })
    ]);
    res.json({ success: true, data: { sent: sent.map(publicReservation), received: received.map(publicReservation) } });
}));

router.post("/reservations/:id/respond", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid reservation ID." });
    if (!["accept", "reject"].includes(req.body.action)) return res.status(400).json({ success: false, message: "Action must be accept or reject." });
    const reservation = await Reservation.findById(req.params.id).populate("book");
    if (!reservation || !reservation.book) return res.status(404).json({ success: false, message: "Reservation not found." });
    if (!reservation.seller.equals(req.user._id)) return res.status(403).json({ success: false, message: "Only the seller can respond." });
    if (reservation.status !== "Pending") return res.status(409).json({ success: false, message: "Reservation has already been processed." });
    if (req.body.action === "accept") {
        if (reservation.book.status !== "Available") return res.status(409).json({ success: false, message: "Book is no longer available." });
        reservation.book.status = "Reserved";
        await reservation.book.save();
        reservation.status = "Accepted";
        await Reservation.updateMany({ book: reservation.book._id, status: "Pending", _id: { $ne: reservation._id } }, { $set: { status: "Rejected" } });
    } else {
        reservation.status = "Rejected";
    }
    await reservation.save();
    res.json({ success: true, data: { reservation: publicReservation(reservation) } });
}));


router.get("/me/orders", requireMobileAuth, asyncRoute(async (req, res) => {
    const orders = await Order.find({ buyer: req.user._id }).sort({ createdAt: -1 }).limit(100).lean();
    res.json({ success: true, data: { orders: orders.map(order => ({
        id: String(order._id),
        amountPaise: order.amount,
        amountRupees: Number((order.amount / 100).toFixed(2)),
        currency: order.currency,
        status: order.status,
        paymentProvider: order.paymentProvider,
        createdAt: order.createdAt,
        paidAt: order.paidAt || null,
        items: (order.items || []).map(item => ({
            bookId: String(item.book),
            title: item.title,
            price: item.price
        }))
    })) } });
}));

router.get("/notifications", requireMobileAuth, asyncRoute(async (req, res) => {
    const notifications = await Notification.find({ recipient: req.user._id }).sort({ createdAt: -1 }).limit(100).lean();
    const unreadCount = await Notification.countDocuments({ recipient: req.user._id, readAt: null });
    res.json({ success: true, data: { notifications: notifications.map(item => ({
        id: String(item._id), type: item.type, title: item.title, message: item.message,
        link: item.link, readAt: item.readAt, createdAt: item.createdAt
    })), unreadCount } });
}));

router.put("/notifications/:id/read", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid notification ID." });
    const result = await Notification.updateOne({ _id: req.params.id, recipient: req.user._id, readAt: null }, { $set: { readAt: new Date() } });
    if (!result.matchedCount) return res.status(404).json({ success: false, message: "Notification not found." });
    res.json({ success: true, message: "Notification marked as read." });
}));

router.put("/notifications/read-all", requireMobileAuth, asyncRoute(async (req, res) => {
    await Notification.updateMany({ recipient: req.user._id, readAt: null }, { $set: { readAt: new Date() } });
    res.json({ success: true, message: "All notifications marked as read." });
}));


function publicExchange(exchange) {
    return {
        id: String(exchange._id),
        status: exchange.status,
        proposerConfirmed: Boolean(exchange.proposerConfirmed),
        recipientConfirmed: Boolean(exchange.recipientConfirmed),
        completedAt: exchange.completedAt || null,
        createdAt: exchange.createdAt || null,
        offeredBook: exchange.offeredBook && typeof exchange.offeredBook === "object" ? publicBook(exchange.offeredBook) : String(exchange.offeredBook),
        requestedBook: exchange.requestedBook && typeof exchange.requestedBook === "object" ? publicBook(exchange.requestedBook) : String(exchange.requestedBook),
        proposer: exchange.proposer && typeof exchange.proposer === "object" ? publicUser(exchange.proposer) : String(exchange.proposer),
        recipient: exchange.recipient && typeof exchange.recipient === "object" ? publicUser(exchange.recipient) : String(exchange.recipient)
    };
}

router.get("/exchange", requireMobileAuth, asyncRoute(async (req, res) => {
    const books = await Book.find({
        owner: { $exists: true, $ne: req.user._id },
        sellerType: { $ne: "shop" },
        ...availableBookFilter()
    }).populate("owner", "username city college accountType shopName").sort({ createdAt: -1 }).limit(60).lean({ getters: true });
    const myBooks = await Book.find({
        owner: req.user._id,
        sellerType: { $ne: "shop" },
        ...availableBookFilter()
    }).sort({ createdAt: -1 }).lean({ getters: true });
    res.json({ success: true, data: { books: books.map(publicBook), myBooks: myBooks.map(publicBook) } });
}));

router.get("/me/exchanges", requireMobileAuth, asyncRoute(async (req, res) => {
    const exchanges = await BookExchange.find({ $or: [{ proposer: req.user._id }, { recipient: req.user._id }] })
        .populate("offeredBook").populate("requestedBook")
        .populate("proposer", "username college city").populate("recipient", "username college city")
        .sort({ updatedAt: -1 });
    res.json({ success: true, data: { exchanges: exchanges.map(publicExchange) } });
}));

router.post("/exchanges", requireMobileAuth, asyncRoute(async (req, res) => {
    const { requestedBookId, offeredBookId } = req.body;
    if (!mongoose.isValidObjectId(requestedBookId) || !mongoose.isValidObjectId(offeredBookId) || String(requestedBookId) === String(offeredBookId)) {
        return res.status(400).json({ success: false, message: "Choose two different valid books." });
    }
    const [requested, offered] = await Promise.all([Book.findById(requestedBookId), Book.findById(offeredBookId)]);
    if (!requested || !offered) return res.status(404).json({ success: false, message: "One or both books were not found." });
    const isAvailable = book => (book.status === "Available" || !book.status) && Number(book.stock ?? 1) > 0;
    if (!isAvailable(requested) || !isAvailable(offered)) return res.status(409).json({ success: false, message: "Both books must be available." });
    if (!offered.owner?.equals(req.user._id) || offered.sellerType === "shop") return res.status(403).json({ success: false, message: "You can only offer your own student listing." });
    if (!requested.owner || requested.owner.equals(req.user._id) || requested.sellerType === "shop") return res.status(400).json({ success: false, message: "Choose another student's listing." });
    const active = await BookExchange.findOne({
        status: { $in: ["Pending", "Accepted"] },
        $or: [{ offeredBook: offered._id }, { requestedBook: offered._id }, { offeredBook: requested._id }, { requestedBook: requested._id }]
    });
    if (active) return res.status(409).json({ success: false, message: "A selected book is already in an active exchange." });
    const exchange = await BookExchange.create({ offeredBook: offered._id, requestedBook: requested._id, proposer: req.user._id, recipient: requested.owner });
    res.status(201).json({ success: true, data: { exchange: publicExchange(exchange) } });
}));

router.post("/exchanges/:id/respond", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id) || !["accept", "reject"].includes(req.body.action)) return res.status(400).json({ success: false, message: "Invalid exchange action." });
    const exchange = await BookExchange.findById(req.params.id);
    if (!exchange) return res.status(404).json({ success: false, message: "Exchange not found." });
    if (!exchange.recipient.equals(req.user._id)) return res.status(403).json({ success: false, message: "Only the requested book owner can respond." });
    if (exchange.status !== "Pending") return res.status(409).json({ success: false, message: "This offer is no longer pending." });
    if (req.body.action === "reject") {
        exchange.status = "Rejected";
        await exchange.save();
        return res.json({ success: true, data: { exchange: publicExchange(exchange) } });
    }
    const [offered, requested] = await Promise.all([Book.findById(exchange.offeredBook), Book.findById(exchange.requestedBook)]);
    const valid = book => book && (book.status === "Available" || !book.status) && Number(book.stock ?? 1) > 0;
    if (!valid(offered) || !valid(requested) || !offered.owner?.equals(exchange.proposer) || !requested.owner?.equals(exchange.recipient)) {
        return res.status(409).json({ success: false, message: "One of the books is no longer available." });
    }
    offered.status = "Reserved";
    requested.status = "Reserved";
    await Promise.all([offered.save(), requested.save()]);
    exchange.status = "Accepted";
    exchange.proposerConfirmed = false;
    exchange.recipientConfirmed = false;
    await exchange.save();
    res.json({ success: true, data: { exchange: publicExchange(exchange) } });
}));

router.post("/exchanges/:id/cancel", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid exchange ID." });
    const exchange = await BookExchange.findById(req.params.id);
    if (!exchange) return res.status(404).json({ success: false, message: "Exchange not found." });
    if (!exchange.proposer.equals(req.user._id) || exchange.status !== "Pending") return res.status(403).json({ success: false, message: "Only your pending offer can be cancelled." });
    exchange.status = "Cancelled";
    await exchange.save();
    res.json({ success: true, data: { exchange: publicExchange(exchange) } });
}));

router.post("/exchanges/:id/confirm", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid exchange ID." });
    const exchange = await BookExchange.findById(req.params.id);
    if (!exchange) return res.status(404).json({ success: false, message: "Exchange not found." });
    if (exchange.status !== "Accepted" || (!exchange.proposer.equals(req.user._id) && !exchange.recipient.equals(req.user._id))) {
        return res.status(403).json({ success: false, message: "You cannot confirm this exchange." });
    }
    if (exchange.proposer.equals(req.user._id)) exchange.proposerConfirmed = true;
    else exchange.recipientConfirmed = true;
    if (exchange.proposerConfirmed && exchange.recipientConfirmed) {
        const [offered, requested] = await Promise.all([Book.findById(exchange.offeredBook), Book.findById(exchange.requestedBook)]);
        if (!offered || !requested || offered.status !== "Reserved" || requested.status !== "Reserved" ||
            !offered.owner?.equals(exchange.proposer) || !requested.owner?.equals(exchange.recipient)) {
            return res.status(409).json({ success: false, message: "Book ownership or availability changed; exchange cannot complete." });
        }
        offered.owner = exchange.recipient;
        requested.owner = exchange.proposer;
        offered.status = "Available";
        requested.status = "Available";
        await Promise.all([offered.save(), requested.save()]);
        exchange.status = "Completed";
        exchange.completedAt = new Date();
    }
    await exchange.save();
    res.json({ success: true, data: { exchange: publicExchange(exchange) } });
}));



router.post("/academic/requests/:academicBookId", requireMobileAuth, asyncRoute(async (req, res) => {
    if (req.user.accountType !== "student") return res.status(403).json({ success: false, message: "Student account required." });
    if (!mongoose.isValidObjectId(req.params.academicBookId)) return res.status(400).json({ success: false, message: "Invalid academic book ID." });
    const academicBook = await AcademicBook.findOne({ _id: req.params.academicBookId, active: true, verificationStatus: "verified" });
    if (!academicBook) return res.status(404).json({ success: false, message: "Verified academic book not found." });
    const existing = await BookRequest.findOne({ student: req.user._id, academicBook: academicBook._id, status: { $in: ["Open", "Matched"] } });
    if (existing) return res.status(409).json({ success: false, message: "You already have an active request." });
    const query = {
        $and: [{ $or: [{ status: "Available" }, { status: { $exists: false } }] }, { $or: [{ stock: { $gt: 0 } }, { stock: { $exists: false } }] }],
        owner: { $ne: req.user._id },
        $or: [{ academicBook: academicBook._id }, { _id: academicBook.sourceBook }]
    };
    const listing = await Book.findOne(query);
    const request = await BookRequest.create({
        student: req.user._id, academicBook: academicBook._id,
        college: academicBook.college, degree: academicBook.degree, course: academicBook.course,
        academicYear: academicBook.academicYear, year: academicBook.year, semester: academicBook.semester,
        ...(listing ? { status: "Matched", matchedBook: listing._id, matchedAt: new Date() } : {})
    });
    res.status(201).json({ success: true, data: { request: {
        id: String(request._id), status: request.status, academicBookId: String(academicBook._id),
        title: academicBook.title, matchedBook: listing ? publicBook(await Book.findById(listing._id).populate("owner", "username city college accountType shopName").lean({ getters: true })) : null
    } } });
}));

router.get("/me/academic-requests", requireMobileAuth, asyncRoute(async (req, res) => {
    const requests = await BookRequest.find({ student: req.user._id }).populate("academicBook")
        .populate({ path: "matchedBook", populate: { path: "owner", select: "username city college accountType shopName" } })
        .sort({ createdAt: -1 }).lean({ getters: true });
    res.json({ success: true, data: { requests: requests.map(item => ({
        id: String(item._id), status: item.status, createdAt: item.createdAt,
        academicBook: item.academicBook ? {
            id: String(item.academicBook._id), subject: item.academicBook.subject,
            subjectCode: item.academicBook.subjectCode, title: item.academicBook.title
        } : null,
        matchedBook: item.matchedBook ? publicBook(item.matchedBook) : null
    })) } });
}));

router.get("/me/academic-books", requireMobileAuth, asyncRoute(async (req, res) => {
    const books = await StudentBook.find({ student: req.user._id }).populate("book").populate("academicBook").sort({ purchasedAt: -1 }).lean({ getters: true });
    res.json({ success: true, data: { books: books.map(item => ({
        id: String(item._id), status: item.status, titleSnapshot: item.titleSnapshot,
        authorSnapshot: item.authorSnapshot, pricePaid: item.pricePaid,
        purchasedAt: item.purchasedAt,
        book: item.book ? publicBook(item.book) : null,
        academicBook: item.academicBook ? { id: String(item.academicBook._id), subject: item.academicBook.subject, subjectCode: item.academicBook.subjectCode, title: item.academicBook.title } : null,
        relistedBookId: item.relistedBook ? String(item.relistedBook) : null
    })) } });
}));

router.post("/me/academic-books/:id/relist", requireMobileAuth, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid owned-book ID." });
    const owned = await StudentBook.findOne({ _id: req.params.id, student: req.user._id, status: "Owned" }).populate("book").populate("academicBook");
    if (!owned || !owned.book || !owned.academicBook) return res.status(404).json({ success: false, message: "This purchased book cannot be relisted." });
    if (["Available", "Reserved"].includes(owned.book.status)) return res.status(409).json({ success: false, message: "This book already has an active listing." });
    const old = owned.book;
    const book = await Book.create({
        title: old.title, author: old.author, description: old.description, price: old.price,
        condition: old.condition, category: old.category, image: old.image, images: old.images,
        academicBook: owned.academicBook._id, owner: req.user._id, sellerType: "student", stock: 1, status: "Available"
    });
    owned.status = "Relisted";
    owned.relistedBook = book._id;
    owned.relistedAt = new Date();
    await owned.save();
    res.status(201).json({ success: true, data: { book: publicBook(await Book.findById(book._id).populate("owner", "username city college accountType shopName").lean({ getters: true })) } });
}));


router.get("/admin/academic", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    const [pending, verified, rejected] = await Promise.all([
        AcademicBook.find({ verificationStatus: "pending", active: true }).populate("submittedBy", "username email college course").populate("sourceBook", "title price").sort({ createdAt: -1 }).lean(),
        AcademicBook.find({ verificationStatus: "verified", active: true }).sort({ college: 1, course: 1, semester: 1, subject: 1 }).limit(500).lean(),
        AcademicBook.find({ verificationStatus: "rejected" }).sort({ updatedAt: -1 }).limit(100).lean()
    ]);
    const shape = item => ({
        id: String(item._id), college: item.college, degree: item.degree, course: item.course,
        academicYear: item.academicYear, year: item.year, semester: item.semester,
        subject: item.subject, subjectCode: item.subjectCode, title: item.title,
        author: item.author, isbn: item.isbn, edition: item.edition, type: item.type,
        verificationStatus: item.verificationStatus, active: item.active,
        submittedBy: item.submittedBy ? { username: item.submittedBy.username, email: item.submittedBy.email } : null,
        sourceBookTitle: item.sourceBook?.title || ""
    });
    res.json({ success: true, data: { pending: pending.map(shape), verified: verified.map(shape), rejected: rejected.map(shape) } });
}));

router.put("/admin/academic/:id/verify", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid academic record ID." });
    const record = await AcademicBook.findById(req.params.id);
    if (!record) return res.status(404).json({ success: false, message: "Academic submission not found." });
    record.verificationStatus = "verified";
    record.active = true;
    record.verifiedBy = req.user._id;
    record.verifiedAt = new Date();
    await record.save();
    res.json({ success: true, message: "Academic record verified." });
}));

router.put("/admin/academic/:id/reject", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid academic record ID." });
    const record = await AcademicBook.findById(req.params.id);
    if (!record) return res.status(404).json({ success: false, message: "Academic submission not found." });
    record.verificationStatus = "rejected";
    record.active = false;
    record.verifiedBy = req.user._id;
    record.verifiedAt = new Date();
    await record.save();
    res.json({ success: true, message: "Academic record rejected." });
}));

router.delete("/admin/academic/:id", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid academic record ID." });
    const record = await AcademicBook.findById(req.params.id);
    if (!record) return res.status(404).json({ success: false, message: "Academic record not found." });
    record.active = false;
    await record.save();
    await BookRequest.updateMany({ academicBook: record._id, status: { $in: ["Open", "Matched"] } }, { $set: { status: "Cancelled", matchedBook: null, matchedAt: null } });
    res.json({ success: true, message: "Academic record archived and active requests closed." });
}));

router.get("/admin/dashboard", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    const [bookCount, userCount, orderCount, soldCount, paidOrders] = await Promise.all([
        Book.countDocuments(), User.countDocuments(), Order.countDocuments(),
        Book.countDocuments({ status: "Sold" }), Order.find({ status: "paid" }).select("amount").lean()
    ]);
    const revenue = paidOrders.reduce((sum, order) => sum + Number(order.amount || 0), 0) / 100;
    res.json({ success: true, data: { bookCount, userCount, orderCount, soldCount, revenue } });
}));

router.get("/admin/books", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    const books = await Book.find({}).populate("owner", "username city college accountType shopName")
        .sort({ createdAt: -1 }).limit(200).lean({ getters: true });
    res.json({ success: true, data: { books: books.map(publicBook) } });
}));

router.delete("/admin/books/:id", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid book ID." });
    const book = await Book.findById(req.params.id);
    if (!book) return res.status(404).json({ success: false, message: "Book not found." });
    await BookRequest.updateMany({ matchedBook: book._id, status: "Matched" }, { $set: { status: "Open", matchedBook: null, matchedAt: null } });
    await BookRequest.updateMany({ matchedBook: book._id }, { $unset: { matchedBook: 1, matchedAt: 1 }, $set: { status: "Open" } });
    await Book.deleteOne({ _id: book._id });
    await Reservation.deleteMany({ book: book._id });
    res.json({ success: true, message: "Book listing deleted." });
}));

router.get("/admin/users", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    const users = await User.find({}).sort({ createdAt: -1 }).limit(300).lean();
    res.json({ success: true, data: { users: users.map(user => ({ ...publicUser(user), isActive: user.isActive !== false, createdAt: user.createdAt })) } });
}));

router.put("/admin/users/:id/toggle", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ success: false, message: "Invalid user ID." });
    if (String(req.user._id) === String(req.params.id)) return res.status(400).json({ success: false, message: "You cannot suspend your own admin account." });
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ success: false, message: "User not found." });
    user.isActive = user.isActive === false;
    await user.save();
    res.json({ success: true, data: { user: { ...publicUser(user), isActive: user.isActive } } });
}));

router.get("/admin/orders", requireMobileAuth, requireAdmin, asyncRoute(async (req, res) => {
    const orders = await Order.find({}).populate("buyer", "username email").sort({ createdAt: -1 }).limit(300).lean();
    res.json({ success: true, data: { orders: orders.map(order => ({
        id: String(order._id), amountPaise: order.amount, amountRupees: Number((order.amount / 100).toFixed(2)),
        currency: order.currency, status: order.status, paymentProvider: order.paymentProvider,
        createdAt: order.createdAt, paidAt: order.paidAt || null,
        buyer: order.buyer ? { id: String(order.buyer._id), username: order.buyer.username, email: order.buyer.email } : null,
        items: (order.items || []).map(item => ({ bookId: String(item.book), title: item.title, price: item.price }))
    })) } });
}));

module.exports = router;
