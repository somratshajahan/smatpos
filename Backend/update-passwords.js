import { MongoClient } from 'mongodb';
import 'dotenv/config';
import bcrypt from 'bcryptjs';

async function updatePasswords() {
  const uri = process.env.MONGODB_URI;
  const client = new MongoClient(uri);
  await client.connect();
  const db = client.db();
  const users = db.collection('platform_users');
  
  const hashedPassword = await bcrypt.hash('11223344', 10);
  
  const result = await users.updateMany(
    { role: { $in: ['super_admin', 'admin', 'business'] } },
    { $set: { password: hashedPassword } }
  );
  
  console.log('Updated:', result.modifiedCount, 'users');
  
  const allUsers = await users.find({}).toArray();
  allUsers.forEach(u => console.log(u.email, u.role));
  
  await client.close();
}

updatePasswords().catch(console.error);