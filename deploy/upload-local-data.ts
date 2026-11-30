// Copies the user data saved in local files (data/users) to Firestore, so the deployed app starts with it.
// Needs Google credentials for the Firebase project: gcloud auth application-default login
//   npx tsx deploy/upload-local-data.ts            signed-in users only
//   npx tsx deploy/upload-local-data.ts --guests   guests too
// An athlete who already has data in Firestore is skipped unless --overwrite is given.
import { FileStore, FirestoreStore } from '../server/storage.js';

const files = new FileStore();
const firestore = new FirestoreStore();
const withGuests = process.argv.includes('--guests');
const overwrite = process.argv.includes('--overwrite');

for (const userId of await files.listUserIds()) {
  if (userId.startsWith('guest-') && !withGuests) continue;
  const local = await files.load(userId);
  if (!local) continue;
  if (!overwrite && (await firestore.load(userId))) {
    console.log(`${userId}: already in Firestore, skipped (use --overwrite to replace)`);
    continue;
  }
  await firestore.save(userId, local);
  console.log(`${userId}: ${local.activities.length} activities, ${local.chatMessages.length} messages, plan: ${local.trainingPlan ? 'yes' : 'no'}`);
}
