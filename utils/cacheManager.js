// Cache manager to share cache invalidation across controllers and routes
let membershipHistoryCache = { data: null, timestamp: 0 };

const clearMembershipHistoryCache = () => {
  membershipHistoryCache = { data: null, timestamp: 0 };
};

const getMembershipHistoryCache = () => membershipHistoryCache;

const setMembershipHistoryCache = (data, timestamp = Date.now()) => {
  membershipHistoryCache = { data, timestamp };
};

module.exports = {
  clearMembershipHistoryCache,
  getMembershipHistoryCache,
  setMembershipHistoryCache
};
