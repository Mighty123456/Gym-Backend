const mongoose = require('mongoose');

const SettingsSchema = new mongoose.Schema({
  // Membership Plan Pricing
  planPricing: {
    type: Map,
    of: Number,
    default: {
      '1month': 1500,
      '2month': 2500,
      '3month': 3500,
      '6month': 5000,
      'yearly': 8000
    }
  },
  // Audit log — every time plan prices change, a record is appended here.
  // This is append-only; records are never deleted so admins always have
  // a complete history of what price was active on any given date.
  priceHistory: [{
    changedAt: {
      type: Date,
      required: true,
      default: Date.now
    },
    // Snapshot of prices BEFORE this change
    previousPrices: {
      type: Map,
      of: Number
    },
    // Snapshot of prices AFTER this change (what became active)
    newPrices: {
      type: Map,
      of: Number
    },
    // Which specific plans changed and by how much
    changes: [{
      plan: { type: String },
      from: { type: Number },
      to: { type: Number }
    }]
  }],
  // Gym Information
  gymInfo: {
    name: {
      type: String,
      default: 'My Gym',
      trim: true
    },
    address: {
      type: String,
      default: '',
      trim: true
    },
    phone: {
      type: String,
      default: '',
      trim: true
    },
    email: {
      type: String,
      default: '',
      trim: true
    },
    website: {
      type: String,
      default: '',
      trim: true
    },
    businessHours: {
      type: String,
      default: '6:00 AM - 10:00 PM',
      trim: true
    },
    gymFoundedDate: {
      type: Date,
      default: new Date('2025-04-02')
    },
    // White-label branding (editable per gym in Admin → Gym Info)
    shortName: { type: String, default: '', trim: true },   // e.g. "STAR GYM" for navbar / slips
    tagline: { type: String, default: '', trim: true },
    city: { type: String, default: '', trim: true },
    logoUrl: { type: String, default: '', trim: true },
    theme: {
      primaryHex: { type: String, default: '#f59e0b', trim: true },
      surface: { type: String, enum: ['slate', 'zinc', 'stone'], default: 'slate' },
      source: { type: String, enum: ['preset', 'logo', 'custom'], default: 'preset' },
      pwaMode: { type: String, enum: ['dark', 'light', 'tinted'], default: 'dark' }
    },
    // Optional GPS geofence for mobile fingerprint check-ins
    geofence: {
      enabled: { type: Boolean, default: false },
      latitude: { type: Number, default: null },
      longitude: { type: Number, default: null },
      radiusMeters: { type: Number, default: 100, min: 20, max: 2000 }
    },
    ownerName: { type: String, default: '', trim: true },
    aboutStory: { type: String, default: '', trim: true },
    socialLinks: {
      instagram: { type: String, default: '', trim: true },
      facebook: { type: String, default: '', trim: true },
      youtube: { type: String, default: '', trim: true },
      whatsapp: { type: String, default: '', trim: true }
    },
    // Footer Information
    footer: {
      openingHours: {
        days: {
          type: String,
          default: 'Monday - Saturday',
          trim: true
        },
        morningHours: {
          type: String,
          default: '6:00 AM - 9:00 AM',
          trim: true
        },
        eveningHours: {
          type: String,
          default: '4:00 PM - 9:00 PM',
          trim: true
        }
      },
      paymentMethods: {
        type: String,
        default: 'Cash, Online Payment',
        trim: true
      },
      contactEmail: {
        type: String,
        default: '',
        trim: true
      },
      contactPhone: {
        type: String,
        default: '',
        trim: true
      }
    }
  },
  // Email/SMTP Settings
  emailSettings: {
    enabled: {
      type: Boolean,
      default: true
    },
    fromEmail: {
      type: String,
      default: '',
      trim: true
    },
    fromName: {
      type: String,
      default: '',
      trim: true
    }
  },
  // UPI payment receiver (per gym). Empty → falls back to UPI_VPA / UPI_PAYEE_NAME env.
  paymentSettings: {
    upiVpa: { type: String, default: '', trim: true },
    upiPayeeName: { type: String, default: '', trim: true }
  },
  // Notification Settings
  notificationSettings: {
    emailNotifications: {
      type: Boolean,
      default: true
    },
    whatsappNotifications: {
      type: Boolean,
      default: true
    },
    renewalReminders: {
      type: Boolean,
      default: true
    },
    expiryReminders: {
      type: Boolean,
      default: true
    }
  },
  // System Preferences
  systemPreferences: {
    currency: {
      type: String,
      default: 'INR',
      enum: ['INR', 'USD', 'EUR'],
      trim: true
    },
    currencySymbol: {
      type: String,
      default: 'Rs.',
      trim: true
    },
    dateFormat: {
      type: String,
      default: 'DD/MM/YYYY',
      enum: ['DD/MM/YYYY', 'MM/DD/YYYY', 'YYYY-MM-DD'],
      trim: true
    },
    timezone: {
      type: String,
      default: 'Asia/Kolkata',
      trim: true
    }
  },
  // System Subscription (Software License)
  systemSubscription: {
    status: {
      type: String,
      enum: ['active', 'inactive', 'grace_period'],
      default: 'active'
    },
    plan: {
      type: String,
      default: 'trial'
    },
    expiryDate: {
      type: Date,
      default: () => new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) // Default 7 days trial
    },
    lastPaymentDate: {
      type: Date
    },
    transactionId: {
      type: String
    }
  },
  // Offers on Plans
  offers: [{
    name: {
      type: String,
      required: true,
      trim: true
    },
    description: { // The "basis" of the offer
      type: String,
      trim: true
    },
    discountType: {
      type: String,
      enum: ['percentage', 'fixed'],
      default: 'fixed'
    },
    discountValue: {
      type: Number,
      required: true,
      min: 0
    },
    applicablePlans: [{
      type: String
    }],
    isActive: {
      type: Boolean,
      default: true
    },
    validUntil: {
      type: Date
    }
  }],
  // Configurable default UI & action permissions per non-owner staff role
  rolePermissions: {
    receptionist: {
      sections: { type: [String], default: undefined },
      actions: { type: mongoose.Schema.Types.Mixed, default: undefined }
    },
    trainer: {
      sections: { type: [String], default: undefined },
      actions: { type: mongoose.Schema.Types.Mixed, default: undefined }
    }
  }
}, {
  timestamps: true
});

// Ensure only one settings document exists
SettingsSchema.statics.getSettings = async function () {
  let settings = await this.findOne();
  if (!settings) {
    settings = await this.create({});
  }
  return settings;
};

module.exports = mongoose.model('Settings', SettingsSchema);
