const env = require('./config/env');
const { connectDb } = require('./config/db');
const { createApp } = require('./app');
const { seedDatabase } = require('./scripts/seed');

async function startServer() {
  await connectDb(env.MONGO_URI);
  console.log('[MongoDB] Connected:', env.MONGO_URI);

  const seedResult = await seedDatabase();
  if (seedResult.seeded) {
    console.log('[Seed]', seedResult.message);
  }

  const app = createApp();
  app.listen(env.PORT, () => {
    console.log(`eVijay Ads API running on http://localhost:${env.PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
