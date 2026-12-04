require("dotenv").config({ path: ".env" });
const express = require("express");
const path = require("path");
const ejsMate = require("ejs-mate");
const connectDB = require("./config/db");

const ExpressError = require("./utils/ExpressError");
const app = express();
const multer = require("multer");
const upload = multer({
    dest: "uploads/"
});
// const multer = require("multer");
// const { storage } = require("./cloudConfig/cloudinary");
const methodOverride = require("method-override");
// app.use(express.urlencoded({ extended: true }));
app.use(methodOverride("_method"));
// Connect Database
connectDB();

// View Engine
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

// Middleware
const passport = require("./config/passpost");
const session = require("express-session");
const flash = require("connect-flash");
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.engine("ejs", ejsMate);

// Static Files
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));

// BookLoop default image (existing root-level book.jpg)
app.get("/book.jpg", (req, res) => {
    res.sendFile(path.join(__dirname, "book.jpg"));
});

const sessionOptions = {
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        expires: Date.now() + 7 * 24 * 60 * 60 * 1000,
        maxAge: 7 * 24 * 60 * 60 * 1000,
        httpOnly: true
    }
};

const authRoutes = require("./routes/auth");
const bookRoutes = require("./routes/books");
const dashboardRoute = require("./routes/dashboard");
const profileRoute=require("./routes/profile");
const wishlistRoute=require("./routes/wishlist");
const reservationRoute = require("./routes/reservations");
const paymentRoutes = require("./routes/payments");
const adminRoutes = require("./routes/admin");
const academicRoutes = require("./routes/academic");
const notificationRoutes = require("./routes/notifications");
const nearbyBookRoutes = require("./routes/nearbyBooks");
const exchangeRoutes = require("./routes/exchange");



const loadWishlist = require("./middleware/loadWishlist");

app.use(session(sessionOptions));
app.use(passport.initialize());
app.use(passport.session());
app.use(flash());
app.use(loadWishlist);

// Versioned JSON API for the native Android app. Existing EJS website routes remain unchanged.
app.use("/api/v1", require("./routes/apiV1"));


app.use((req, res, next) => {
    if (req.user && req.user.isActive === false) {
        req.logout(() => res.redirect("/login"));
        return;
    }
    res.locals.success = req.flash("success") || [];
    res.locals.error = req.flash("error") || [];
    res.locals.currentUser = req.user || null;
    next();
});

// Routes 
app.use(authRoutes);
app.use(bookRoutes);
app.use("/", dashboardRoute);
app.use("/",profileRoute);
app.use("/",wishlistRoute);
app.use("/", reservationRoute);
app.use("/", paymentRoutes);
app.use("/admin", adminRoutes);
app.use("/", academicRoutes);
app.use("/", notificationRoutes);
app.use("/", nearbyBookRoutes);
app.use("/", exchangeRoutes);


// Home Route
app.get("/", (req, res) => {
    res.render("home", {
        title: "Home",
        currentUser: req.user || null
    });
});



// app.get("/books", (req, res) => {
//     res.render("books/index", {
//         title: "Browse Books",
//         currentUser: req.user || null
//     });
// });

app.use((req, res, next) => {
    next(new ExpressError(404, "Page Not Found"));
});

app.use((err, req, res, next) => {
    const statusCode = err.statusCode || err.status || 500;
    const message = err.message || "Something Went Wrong";

    if (req.originalUrl.startsWith("/api/")) {
        if (statusCode >= 500) console.error("API error:", err);
        return res.status(statusCode).json({ success: false, message });
    }

    res.status(statusCode);
    res.render("error", {
        title: "Error",
        message,
        statusCode
    });
});

// Start Server
const PORT = process.env.PORT || 3000;



app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
});
