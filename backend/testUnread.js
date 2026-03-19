import mongoose from 'mongoose';
import dotenv from 'dotenv';
import ProjectSupportUser from './model/ProjectSupportUser.js';
import Project from './model/project.js';
import SupportUser from './model/supportUser.js';
import { getPersonalizedUnreadCount, getChatUnreadCount } from './utils/unreadCounts.js';

dotenv.config();

async function check() {
    await mongoose.connect(process.env.MONGO_URI);
    console.log("Connected to MongoDB.");

    // Find a support user
    const supportUsers = await SupportUser.find();
    if (!supportUsers.length) {
        console.log("No support users found.");
        process.exit(1);
    }

    const testUser = supportUsers[0];
    console.log("Testing with support user:", testUser.username, testUser._id);

    const assignments = await ProjectSupportUser.find({ supportUserId: testUser._id, isActive: true }).populate('projectId');

    for (const assignment of assignments) {
        const project = assignment.projectId;
        if (!project) continue;

        console.log(`Checking project: ${project.projectName}`);

        const count = await getPersonalizedUnreadCount(project, testUser._id, 'support');
        console.log(`Personalized total count for ${testUser.username} in ${project.projectName} is:`, count);

        // check individualized chats
        const metaName = project.collections.metadata;
        const msgName = project.collections.messages;
        const MetaModel = mongoose.models[metaName] || mongoose.connection.model(metaName, new mongoose.Schema({}, { strict: false }));
        const MsgModel = mongoose.models[msgName] || mongoose.connection.model(msgName, new mongoose.Schema({}, { strict: false }));

        const metas = await MetaModel.find();
        let manualSum = 0;
        for (const meta of metas) {
            const chatUnread = await getChatUnreadCount(project, meta.chatId, testUser._id, 'support');
            console.log(` - Chat ${meta.chatId}: ${chatUnread} (effectiveOwner=${meta.assignedTo || meta.originalAssignedTo || 'null'})`);
            manualSum += chatUnread;

            // if chatUnread is 0, let's see why
            const uidStr = testUser._id.toString();
            const q = { chatId: meta.chatId, senderType: 'student', status: { $ne: 'seen' }, isDeleted: false };
            const mCount = await MsgModel.countDocuments(q);
            console.log(`   -> Raw DB messages matching student & not seen = ${mCount}`);
        }
        console.log(`Manual Sum of all chats: ${manualSum}`);
    }

    mongoose.disconnect();
}

check().catch(console.error);
