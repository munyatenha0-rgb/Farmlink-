// FarmLink API + static site, served from one Cloudflare Worker.
// Everything under /api/* lands here; every other path is served from /public by the assets binding.
import { HttpError, json, checkSameOrigin, errorBody, newRequestId } from './http.js';
import * as account from './account.js';
import * as shops from './shops.js';
import * as admin from './admin.js';
import * as reports from './reports.js';
import * as orders from './orders.js';
import * as community from './community.js';

const ID = '([0-9a-f-]{36})';
const ROUTES = [
  ['GET', /^\/api\/health$/, account.health],
  ['GET', /^\/api\/config$/, account.config],
  ['GET', /^\/api\/email-available$/, account.emailAvailable],

  ['POST', /^\/api\/signup$/, account.signup],
  ['POST', /^\/api\/login$/, account.login],
  ['POST', /^\/api\/login\/2fa$/, account.loginTwoFactor],
  ['POST', /^\/api\/logout$/, account.logout],
  ['POST', /^\/api\/auth\/google$/, account.googleAuth],
  ['GET', /^\/api\/me$/, account.me],
  ['DELETE', /^\/api\/me$/, account.deleteMe],

  ['POST', /^\/api\/password$/, account.changePassword],
  ['POST', /^\/api\/password\/forgot$/, account.forgotPassword],
  ['POST', /^\/api\/password\/reset$/, account.resetPassword],
  ['POST', /^\/api\/email\/verify$/, account.verifyEmail],
  ['POST', /^\/api\/email\/resend$/, account.resendVerification],
  ['POST', /^\/api\/2fa\/setup$/, account.twoFactorSetup],
  ['POST', /^\/api\/2fa\/enable$/, account.twoFactorEnable],
  ['POST', /^\/api\/2fa\/disable$/, account.twoFactorDisable],
  ['POST', /^\/api\/2fa\/recovery-codes$/, account.newRecoveryCodes],

  ['PUT', /^\/api\/shop$/, shops.saveShop],
  ['PUT', /^\/api\/payout$/, shops.savePayout],
  ['POST', /^\/api\/listings$/, shops.addListing],
  ['PUT', new RegExp(`^/api/listings/${ID}$`), shops.updateListing],
  ['DELETE', new RegExp(`^/api/listings/${ID}$`), shops.deleteListing],

  ['GET', /^\/api\/shops$/, shops.listShops],
  ['GET', new RegExp(`^/api/shops/${ID}$`), shops.getShop],
  ['GET', /^\/api\/search$/, shops.search],
  ['POST', /^\/api\/inquiries$/, shops.inquiry],
  ['POST', /^\/api\/orders$/, orders.createOrder],
  ['POST', /^\/api\/orders\/lookup$/, orders.lookupOrder],
  ['POST', /^\/api\/reviews$/, orders.postReview],
  ['GET', /^\/api\/my\/orders$/, orders.myOrders],
  ['POST', new RegExp(`^/api/my/orders/${ID}/status$`), orders.setPartStatus],
  ['POST', new RegExp(`^/api/my/orders/${ID}/paid$`), orders.setPartPaid],
  ['POST', /^\/api\/reports$/, reports.submitReport],
  ['GET', new RegExp(`^/api/images/${ID}$`), shops.serveImage],

  // community: posts, follows, likes, reports (see backend/community.js)
  ['GET', /^\/api\/feed$/, community.feed],
  ['GET', /^\/api\/community\/me$/, community.myDevice],
  ['GET', /^\/api\/community\/places$/, community.places],
  ['GET', /^\/api\/community\/search$/, community.communitySearch],
  ['GET', /^\/api\/posts\/batch$/, community.postsBatch],
  ['POST', /^\/api\/posts$/, community.createPost],
  ['GET', new RegExp(`^/api/posts/${ID}$`), community.getPost],
  ['DELETE', new RegExp(`^/api/posts/${ID}$`), community.deletePost],
  ['POST', new RegExp(`^/api/posts/${ID}/like$`), community.like],
  ['DELETE', new RegExp(`^/api/posts/${ID}/like$`), community.unlike],
  ['POST', new RegExp(`^/api/posts/${ID}/report$`), community.reportPost],
  ['POST', /^\/api\/requests$/, community.createRequest],
  ['GET', /^\/api\/my\/posts$/, community.myPosts],
  ['GET', new RegExp(`^/api/shops/${ID}/community$`), community.shopCommunity],
  ['POST', new RegExp(`^/api/shops/${ID}/follow$`), community.follow],
  ['DELETE', new RegExp(`^/api/shops/${ID}/follow$`), community.unfollow],

  ['GET', /^\/api\/admin\/summary$/, admin.summary],
  ['GET', /^\/api\/admin\/shops$/, admin.adminShops],
  ['POST', new RegExp(`^/api/admin/shops/${ID}/hidden$`), admin.hideShop],
  ['GET', /^\/api\/admin\/inquiries$/, admin.adminInquiries],
  ['POST', new RegExp(`^/api/admin/shops/${ID}/verified$`), admin.setFarmVerified],
  ['DELETE', new RegExp(`^/api/admin/inquiries/${ID}$`), admin.deleteInquiry],
  ['GET', /^\/api\/admin\/log$/, admin.adminLog],
  ['GET', /^\/api\/admin\/analytics$/, admin.analytics],
  ['GET', /^\/api\/admin\/payouts$/, admin.payouts],
  ['POST', new RegExp(`^/api/admin/payouts/${ID}/paid$`), admin.markPayout],
  ['GET', /^\/api\/admin\/reviews$/, admin.adminReviews],
  ['POST', new RegExp(`^/api/admin/reviews/${ID}/hidden$`), admin.hideReview],
  ['GET', /^\/api\/admin\/reports$/, admin.adminReports],
  ['POST', new RegExp(`^/api/admin/reports/${ID}/status$`), admin.setReportStatus],
  ['GET', /^\/api\/admin\/posts$/, community.adminPosts],
  ['POST', new RegExp(`^/api/admin/posts/${ID}/status$`), community.adminSetPostStatus],
];

export default {
  async fetch(request, env, exec) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const c = {
      request, env, exec, url,
      requestId: newRequestId(),
      now: Math.floor(Date.now() / 1000),
      secure: url.protocol === 'https:',
      ip: request.headers.get('cf-connecting-ip') || 'local',
    };
    try {
      checkSameOrigin(request, url);
      const path = url.pathname.replace(/\/+$/, '');
      let pathMatched = false;
      for (const [method, pattern, handler] of ROUTES) {
        const m = pattern.exec(path);
        if (!m) continue;
        pathMatched = true;
        if (method !== request.method) continue;
        return await handler(c, ...m.slice(1));
      }
      throw new HttpError(pathMatched ? 405 : 404, pathMatched ? 'That method is not allowed here.' : 'Not found.');
    } catch (err) {
      if (err instanceof HttpError) {
        const headers = err.status === 429 ? { 'retry-after': String(err.extra.retryAfter || 60) } : {};
        return json(errorBody(err, c), err.status, headers);
      }
      console.error(`[${c.requestId}] Unhandled error:`, err && err.stack ? err.stack : err);
      return json(errorBody(new HttpError(500, 'Something went wrong on our side. Please try again.'), c), 500);
    }
  },
};
