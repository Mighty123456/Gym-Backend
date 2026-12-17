const mongoose = require('mongoose');
const Product = require('../models/Product');
const ProductCategory = require('../models/ProductCategory');
const StoreSale = require('../models/StoreSale');
const SalePayment = require('../models/SalePayment');
const User = require('../models/User');
const { uploadToCloudinary, deleteFromCloudinary } = require('../services/cloudinaryService');
const { sendEmail, createStoreBalanceEmail, createStorePurchaseSuccessEmail } = require('../services/emailService');
const logger = require('../utils/logger');
const { runInBackground } = require('../utils/background');
const { clearCache } = require('../middleware/cache');
const { istYearRange } = require('../utils/formatters');

// Members list caches each member's store balance; clear it (and dashboard caches)
// after any sale/payment change. Lazy require avoids a load-order cycle.
const clearBalanceCaches = () => {
    try { require('./userController').invalidateUserCaches(); }
    catch (e) { logger.warn('Could not clear user caches: %s', e.message); }
};

// --- PRODUCT CATEGORIES ---

exports.createCategory = async (req, res) => {
    try {
        const category = await ProductCategory.create(req.body);
        clearCache('/api/store');
        res.status(201).json({ success: true, data: category });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

exports.getCategories = async (req, res) => {
    try {
        const categories = await ProductCategory.find({ isActive: true }).lean();
        res.set('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
        res.status(200).json({ success: true, data: categories });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

// --- PRODUCTS ---

exports.createProduct = async (req, res) => {
    try {
        let productData = { ...req.body };

        // Handle Image Upload
        if (req.file) {
            // Get category name for folder
            const category = await ProductCategory.findById(productData.category);
            const folderName = category ? `products/${category.name.toLowerCase().replace(/\s+/g, '-')}` : 'products/uncategorized';

            const imageUrl = await uploadToCloudinary(
                req.file.buffer,
                req.file.mimetype,
                folderName
            );
            productData.image = imageUrl;
        }

        const product = await Product.create(productData);
        clearCache('/api/store');
        res.status(201).json({ success: true, data: product });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

exports.getProducts = async (req, res) => {
    try {
        await require('../services/paymentService').releaseExpiredStoreOrders().catch(() => {});
        const query = req.query.includeInactive === 'true' ? {} : { status: 'active' };
        const products = await Product.find(query).populate('category').lean();

        // Calculate purchasing behavior stats (Ratings based on Sales)
        // We look at confirmed and completed sales
        const salesStats = await StoreSale.aggregate([
            { $match: { orderStatus: { $in: ['confirmed', 'completed'] } } },
            { $unwind: '$items' },
            {
                $group: {
                    _id: '$items.product',
                    totalSold: { $sum: '$items.quantity' },
                    uniqueBuyers: { $sum: 1 }
                }
            }
        ]);

        const statsMap = {};
        salesStats.forEach(stat => {
            statsMap[stat._id.toString()] = stat;
        });

        // Attach stats to products (purely sales / popularity without fabricated star reviews)
        const productsWithStats = products.map(product => {
            const stats = statsMap[product._id.toString()] || { totalSold: 0, uniqueBuyers: 0 };
            const totalSold = stats.totalSold;

            return {
                ...product,
                totalSold: totalSold,
                rating: null,
                ratingCount: 0
            };
        });

        // Stock changes with every sale/cancellation: browsers/CDNs must revalidate, never
        // serve a stale copy (the short server-side cache is cleared on stock changes).
        res.set('Cache-Control', 'no-cache');
        res.status(200).json({ success: true, data: productsWithStats });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

exports.updateProduct = async (req, res) => {
    try {
        let updateData = { ...req.body };

        // Handle Image Upload
        if (req.file) {
            // Get category name for folder (either from updateData or from existing product)
            let categoryId = updateData.category;
            if (!categoryId) {
                const existingProduct = await Product.findById(req.params.id);
                categoryId = existingProduct?.category;
            }

            const category = await ProductCategory.findById(categoryId);
            const folderName = category ? `products/${category.name.toLowerCase().replace(/\s+/g, '-')}` : 'products/uncategorized';

            const imageUrl = await uploadToCloudinary(
                req.file.buffer,
                req.file.mimetype,
                folderName
            );
            updateData.image = imageUrl;
        }

        const product = await Product.findByIdAndUpdate(req.params.id, updateData, {
            new: true,
            runValidators: true
        });

        if (!product) {
            return res.status(404).json({ success: false, error: 'Product not found' });
        }
        clearCache('/api/store');
        res.status(200).json({ success: true, data: product });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

exports.deleteProduct = async (req, res) => {
    try {
        const product = await Product.findById(req.params.id);
        if (!product) throw new Error('Product not found');

        // Delete from Cloudinary if image exists and is not a placeholder
        if (product.image && product.image.includes('cloudinary.com')) {
            try {
                // Extract public ID: https://res.cloudinary.com/cloud/image/upload/v123/folder/id.jpg -> folder/id
                const parts = product.image.split('/upload/');
                if (parts.length > 1) {
                    const idWithExtension = parts[1].split('/').slice(1).join('/');
                    const publicId = idWithExtension.split('.')[0];
                    await deleteFromCloudinary(publicId);
                }
            } catch (cloudErr) {
                console.error('Failed to delete image from Cloudinary:', cloudErr);
                // Don't fail the product deletion if image cleanup fails
            }
        }

        // Soft delete: Mark as inactive
        product.status = 'inactive';
        product.image = 'https://placehold.co/600x400?text=Deleted'; // Set to deleted placeholder
        await product.save();
        clearCache('/api/store');

        res.status(200).json({ success: true, data: {} });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

// --- SALES & PAYMENTS ---

exports.createSale = async (req, res) => {
    // 0. Payload Pre-Validation
    const { items, customerEmail, customerName, customerPhone, paymentMode } = req.body;
    let rawPaidAmount = req.body.paidAmount;

    // POST /api/store/sales is public (no protect), so req.user is never set here: every
    // order is a guest order and can't be marked paid by the caller. (Kept defensive in case
    // an authenticated admin route is ever added in front of this handler.)
    const isAdmin = Boolean(req.user && req.user.role === 'admin');
    const safePaidAmount = isAdmin ? (Number(rawPaidAmount) || 0) : 0;

    if (!Array.isArray(items) || items.length === 0) {
        return res.status(400).json({ success: false, error: 'Items must be a non-empty array' });
    }

    for (const item of items) {
        if (!item || !item.productId || !mongoose.Types.ObjectId.isValid(item.productId)) {
            return res.status(400).json({ success: false, error: 'Each item must have a valid productId' });
        }
        const qty = Number(item.quantity);
        if (!Number.isInteger(qty) || qty <= 0) {
            return res.status(400).json({ success: false, error: `Invalid quantity for product ${item.productId}. Must be a positive whole integer.` });
        }
    }

    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        // 1. Calculate Totals & Verify Stock strictly on the server
        let totalAmount = 0;
        const saleItems = [];

        for (const item of items) {
            const qty = Number(item.quantity);
            const product = await Product.findById(item.productId).session(session);

            if (!product) {
                throw new Error(`Product not found: ${item.productId}`);
            }
            // Deleted/hidden products are 'inactive' and must not be purchasable
            if (product.status !== 'active') {
                throw new Error(`${product.name} is no longer available`);
            }
            if (product.stockQuantity < qty) {
                throw new Error(`Insufficient stock for ${product.name}. Available: ${product.stockQuantity}`);
            }

            // Deduct Stock
            product.stockQuantity -= qty;
            await product.save({ session });

            const itemDiscount = product.discount || 0;
            // Rounded to whole rupees (client StorePage uses the same rule)
            const finalPrice = Math.round(product.price - (product.price * itemDiscount / 100));

            // Fetch category for name
            const category = await ProductCategory.findById(product.category).session(session);

            saleItems.push({
                product: product._id,
                productName: product.name,
                categoryId: product.category,
                categoryName: category?.name || 'Uncategorized',
                quantity: qty,
                originalPrice: product.price,
                discount: itemDiscount,
                priceAtSale: finalPrice
            });

            totalAmount += (finalPrice * qty);
        }

        // Clamp paid amount on the server: Cannot exceed calculated totalAmount
        const finalSafePaidAmount = Math.min(safePaidAmount, totalAmount);

        // 2. Identify Member (Smart Match only for authenticated calls or guest otherwise)
        let memberId = null;
        let guestDetails = null;

        if (customerEmail && isAdmin) {
            const member = await User.findOne({ email: customerEmail.trim().toLowerCase() }).session(session);
            if (member) {
                memberId = member._id;
                if (!member.isProteinUser) {
                    member.isProteinUser = true;
                    await member.save({ session });
                }
            } else {
                guestDetails = {
                    name: customerName || 'Guest',
                    email: customerEmail.trim().toLowerCase(),
                    phone: customerPhone
                };
            }
        } else {
            // For public checkout, always record as guest details
            guestDetails = {
                name: customerName || 'Store Customer',
                email: customerEmail ? customerEmail.trim().toLowerCase() : undefined,
                phone: customerPhone
            };
        }

        // 3. Create Sale Record
        const sale = await StoreSale.create([{
            member: memberId,
            guestDetails: guestDetails,
            items: saleItems,
            totalAmount: totalAmount,
            paidAmount: finalSafePaidAmount,
            paymentMode: paymentMode || 'cash'
        }], { session });

        const newSale = sale[0]; // create returns array with session

        // 4. Record Payment (if any)
        if (finalSafePaidAmount > 0) {
            await SalePayment.create([{
                sale: newSale._id,
                amount: finalSafePaidAmount,
                paymentMode: paymentMode || 'cash',
                receivedBy: 'System'
            }], { session });
        }

        await session.commitTransaction();
        clearBalanceCaches(); // store balances shown in the members list changed
        clearCache('/api/store'); // stock changed: drop the cached product list
        res.status(201).json({ success: true, data: newSale });

    } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        res.status(400).json({ success: false, error: error.message });
    } finally {
        session.endSession();
    }
};

exports.getSales = async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 0; // 0 = no limit (backwards compat)
        const skip = (page - 1) * limit;
        const year = parseInt(req.query.year) || 0;

        // Build query filter
        const query = {};
        let yearRange = null;
        if (year > 0) {
            // IST year (server runs in UTC)
            yearRange = istYearRange(year);
            query.createdAt = { $gte: yearRange.start, $lte: yearRange.end };
        }

        // Build query chain
        const lightweight = req.query.lightweight === 'true';
        // view=revenue: what Store Revenue aggregates (items + payment mode), no populates
        const revenueView = req.query.view === 'revenue';
        // Revenue belongs to the date money was received (SalePayment.paymentDate), not the
        // order date: also include older sales that received a payment during this year.
        if (revenueView && yearRange) {
            const paidSaleIds = await SalePayment.distinct('sale', {
                paymentDate: { $gte: yearRange.start, $lte: yearRange.end }
            });
            delete query.createdAt;
            query.$or = [
                { createdAt: { $gte: yearRange.start, $lte: yearRange.end } },
                { _id: { $in: paidSaleIds } }
            ];
        }
        let salesQuery = StoreSale.find(query);

        if (revenueView) {
            salesQuery = salesQuery.select(
                'createdAt paidAmount paymentStatus orderStatus totalAmount paymentMode ' +
                'member guestDetails.name ' + // so Recent Sales can show the buyer, not always "GUEST"
                'items.product items.productName items.categoryId items.categoryName items.priceAtSale items.quantity'
            ).populate('member', 'name');
        } else if (!lightweight) {
            salesQuery = salesQuery
                .populate('member', 'name email photo')
                .populate('items.product', 'name');
        } else {
            // PERF: Reports only needs these fields for aggregation — skip all nested items/guest data
            salesQuery = salesQuery.select('createdAt paidAmount paymentStatus orderStatus totalAmount');
        }
        
        salesQuery = salesQuery.sort({ createdAt: -1 });

        if (limit > 0) {
            salesQuery = salesQuery.skip(skip).limit(limit);
        }

        // Count only when paginating (limit 0 = all rows, so total = rows returned),
        // and in parallel with the page query instead of before it
        const [sales, countedTotal] = await Promise.all([
            salesQuery.lean(),
            limit > 0 ? StoreSale.countDocuments(query) : Promise.resolve(null)
        ]);
        const totalSales = countedTotal ?? sales.length;

        if (revenueView && sales.length > 0) {
            // Attach each sale's payments so clients can bucket partial payments by their date
            const payments = await SalePayment.find({ sale: { $in: sales.map(x => x._id) } })
                .select('sale amount paymentMode paymentDate')
                .lean();
            const bySale = new Map();
            for (const p of payments) {
                const k = String(p.sale);
                if (!bySale.has(k)) bySale.set(k, []);
                bySale.get(k).push({ amount: p.amount, paymentMode: p.paymentMode, paymentDate: p.paymentDate });
            }
            for (const sale of sales) sale.payments = bySale.get(String(sale._id)) || [];
        }

        res.status(200).json({
            success: true,
            data: sales,
            pagination: {
                total: totalSales,
                page,
                limit,
                pages: limit > 0 ? Math.ceil(totalSales / limit) : 1
            }
        });
    } catch (error) {
        logger.error('getSales Error: %s', error.message);
        res.status(400).json({ success: false, error: error.message });
    }
};

const { settleOpenPaymentsManually } = require('../services/paymentService');

exports.addPayment = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const { saleId, paymentMode, notes } = req.body;
        // Coerce + validate: a string "500" used to concatenate (paidAmount += "500")
        const amount = Number(req.body.amount);
        if (!Number.isFinite(amount) || amount <= 0) {
            throw new Error('Payment amount must be a positive number');
        }
        if (!mongoose.Types.ObjectId.isValid(saleId)) throw new Error('Invalid sale id');

        const sale = await StoreSale.findById(saleId).populate('member').session(session);
        if (!sale) throw new Error('Sale not found');
        if (sale.orderStatus === 'cancelled') {
            throw new Error('Cannot add a payment to a cancelled sale');
        }

        const remainingBalance = sale.totalAmount - sale.paidAmount;
        if (amount > remainingBalance) {
            throw new Error(`Payment exceeds remaining balance of ₹${remainingBalance}`);
        }

        // Add Payment Record
        await SalePayment.create([{
            sale: saleId,
            amount,
            paymentMode,
            notes,
            receivedBy: 'Admin'
        }], { session });

        // Update Sale Totals
        sale.paidAmount += amount;
        await sale.save({ session });

        // Fully paid by hand: close any open online order for this sale (no double credit)
        if (sale.paidAmount >= sale.totalAmount) {
            await settleOpenPaymentsManually({ sale: sale._id }, 'store_paid_manually', session);
        }

        await session.commitTransaction();

        // Email only after the payment is durably committed (never inside the transaction)
        const customerEmail = sale.member ? sale.member.email : sale.guestDetails?.email;
        const customerName = sale.member ? sale.member.name : sale.guestDetails?.name;

        if (customerEmail) runInBackground('store payment email', async () => {
            try {
                if (sale.balanceAmount > 0) {
                    await sendEmail({
                        email: customerEmail,
                        subject: 'Payment Received Update - {{GYM_NAME}} Store',
                        html: createStoreBalanceEmail(sale, customerName)
                    });
                } else {
                    // Fetch full sale with populated items for the success email
                    const fullSale = await StoreSale.findById(sale._id).populate('items.product');
                    await sendEmail({
                        email: customerEmail,
                        subject: 'Purchase Successful - {{GYM_NAME}} Store 🎉',
                        html: createStorePurchaseSuccessEmail(fullSale, customerName)
                    });
                }
            } catch (mailError) {
                logger.error('Failed to send store payment email: %s', mailError.message);
            }
        });

        clearBalanceCaches(); // store balances shown in the members list changed
        res.status(200).json({ success: true, data: sale });

    } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        res.status(400).json({ success: false, error: error.message });
    } finally {
        session.endSession();
    }
};

exports.approveSale = async (req, res) => {
    try {
        const sale = await StoreSale.findById(req.params.id);
        if (!sale) throw new Error('Sale not found');

        // Check if fully paid
        if (sale.paymentStatus !== 'paid') {
            throw new Error(`Cannot approve sale. Payment is not fully completed (Current status: ${sale.paymentStatus})`);
        }

        sale.orderStatus = 'confirmed';
        await sale.save();
        await settleOpenPaymentsManually({ sale: sale._id }, 'store_sale_approved');

        clearBalanceCaches(); // store balances shown in the members list changed
        res.status(200).json({ success: true, data: sale });
    } catch (error) {
        res.status(400).json({ success: false, error: error.message });
    }
};

exports.rejectSale = async (req, res) => {
    const session = await mongoose.startSession();
    session.startTransaction();

    try {
        const sale = await StoreSale.findById(req.params.id).session(session);
        if (!sale) throw new Error('Sale not found');

        if (sale.orderStatus === 'cancelled') throw new Error('Sale is already cancelled');
        if (sale.paymentStatus === 'paid' || (sale.paidAmount || 0) > 0) {
            throw new Error('Cannot reject an order that has already received payment.');
        }

        // Restore Stock
        for (const item of sale.items) {
            await Product.findByIdAndUpdate(item.product, {
                $inc: { stockQuantity: item.quantity }
            }, { session });
        }

        sale.orderStatus = 'cancelled';
        await sale.save({ session });

        // Its open online order must not be able to "pay" (and re-confirm) a cancelled sale
        const Payment = require('../models/Payment');
        await Payment.updateMany(
            { sale: sale._id, status: { $in: ['created', 'expired', 'failed'] } },
            { $set: { status: 'cancelled', 'meta.cancelledReason': 'sale_cancelled', 'meta.cancelledAt': new Date() } },
            { session }
        );

        await session.commitTransaction();
        clearBalanceCaches(); // store balances shown in the members list changed
        clearCache('/api/store'); // stock restored
        res.status(200).json({ success: true, data: sale });
    } catch (error) {
        if (session.inTransaction()) await session.abortTransaction();
        res.status(400).json({ success: false, error: error.message });
    } finally {
        session.endSession();
    }
};
