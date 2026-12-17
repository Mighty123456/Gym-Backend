const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
require('dotenv').config();

const Admin = require('./models/Admin');

async function createAdminUser() {
    try {
        // Connect to MongoDB
        await mongoose.connect(process.env.MONGODB_URI);
        console.log('Connected to MongoDB...');

        // Admin credentials from environment variables
        const adminEmail = process.env.ADMIN_EMAIL || process.env.SEED_ADMIN_EMAIL;
        const adminPassword = process.env.ADMIN_PASSWORD || process.env.SEED_ADMIN_PASSWORD;

        if (!adminEmail || !adminPassword) {
            console.error('❌ Error: ADMIN_EMAIL and ADMIN_PASSWORD must be set in your .env file.');
            process.exit(1);
        }

        const adminData = {
            email: adminEmail.trim().toLowerCase(),
            password: adminPassword
        };

        // Check if admin already exists
        const existingAdmin = await Admin.findOne({ email: adminData.email });
        if (existingAdmin) {
            console.log(`ℹ️ Admin (${adminData.email}) already exists.`);
            process.exit(0);
        }

        // Hash the password
        const hashedPassword = await bcrypt.hash(adminData.password, 12);

        // Create new admin
        await Admin.create({
            email: adminData.email,
            password: hashedPassword
        });

        console.log('✅ Admin created successfully for:', adminData.email);

    } catch (error) {
        console.error('Error creating admin:', error);
    } finally {
        // Close the database connection
        await mongoose.connection.close();
        process.exit(0);
    }
}

// Run the function
createAdminUser(); 