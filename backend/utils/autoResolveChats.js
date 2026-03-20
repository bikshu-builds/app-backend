import cron from "node-cron";
import mongoose from "mongoose";
import Project from "../model/project.js";
import { getMetadataModel } from "../model/dynamic/metadataModel.js";
import { getMessageModel } from "../model/dynamic/messageModel.js";
import SupportUser from "../model/supportUser.js";
import Admin from "../model/Admin.js";
import { encryptMessageCBC as encryptMessage, decryptMessage } from "../utils/messageEncryption.js";

// 15 minutes timeout
const AUTO_RESOLVE_MINUTES = 2;

export const startAutoResolveCron = (io) => {
    // Run every minute
    cron.schedule("* * * * *", async () => {
        try {
            const projects = await Project.find({});
            const now = new Date();
            const thresholdTime = new Date(now.getTime() - AUTO_RESOLVE_MINUTES * 60000);

            for (const project of projects) {
                if (!project.collections || !project.collections.metadata) continue;

                const MetadataModel = getMetadataModel(project.collections.metadata);
                const MessageModel = getMessageModel(project.collections.messages);

                // Find pending or unresolved chats where the last message is older than the threshold
                // AND the last person to speak was an AGENT (support or admin).
                const expiredChats = await MetadataModel.find({
                    projectId: project.projectId,
                    status: { $in: ["pending", "unresolved"] },
                    "lastMessageDetails.timestamp": { $lt: thresholdTime },
                    "lastMessageDetails.senderRole": { $in: ["support", "admin"] }
                }).lean();

                if (expiredChats.length > 0) {
                    console.log(`[Auto-Resolve] Found ${expiredChats.length} expired chats for project ${project.projectId}`);
                }

                for (const chat of expiredChats) {
                    try {
                        const assignedAgentId = chat.assignedTo || chat.lastMessageDetails?.activeAssigneeAtTimeOfMessage || null;

                        let resolvedUserId = null;
                        let resolvedUserName = null;

                        // ── 1. AGENT ATTRIBUTION ──
                        if (assignedAgentId) {
                            try {
                                let agent = await SupportUser.findById(assignedAgentId).select('username email').lean();
                                if (!agent) {
                                    agent = await Admin.findById(assignedAgentId).select('username email').lean();
                                }
                                if (agent) {
                                    resolvedUserId = String(agent._id);
                                    resolvedUserName = agent.username || agent.email || "Agent";
                                }
                            } catch (e) {
                                console.error("Could not find agent for auto-resolve attribution", e);
                            }
                        }

                        // ── 1b. ARCHIVE originalAssignedTo into originalAssigneeHistory ──
                        const currentOriginalId = chat.originalAssignedTo || null;
                        let currentOriginalName = null;
                        if (currentOriginalId) {
                            try {
                                let origAgent = await SupportUser.findById(currentOriginalId).select('username email').lean();
                                if (!origAgent) origAgent = await Admin.findById(currentOriginalId).select('username email').lean();
                                if (origAgent) currentOriginalName = origAgent.username || origAgent.email || null;
                            } catch (_) { }
                        }
                        const originalAssigneeEntry = currentOriginalId
                            ? [{ agentId: currentOriginalId, agentName: currentOriginalName, chatId: chat.chatId, assignedAt: new Date() }]
                            : [];

                        // ── 2. DURATION CALCULATION ──
                        let durationStr = "Auto";
                        try {
                            let lastResolvedAt = null;
                            if (chat.resolvedBy && chat.resolvedBy.length > 0) {
                                const lastEntry = chat.resolvedBy[chat.resolvedBy.length - 1];
                                if (lastEntry && lastEntry.resolvedAt) {
                                    lastResolvedAt = new Date(lastEntry.resolvedAt);
                                }
                            }

                            const query = { chatId: chat.chatId, senderType: 'student' };
                            if (lastResolvedAt) {
                                query.createdAt = { $gt: lastResolvedAt };
                            }

                            const firstMsgSinceOpen = await MessageModel.findOne(query).sort({ createdAt: 1 }).lean();

                            if (firstMsgSinceOpen && firstMsgSinceOpen.createdAt) {
                                const resolvedAtTimeMs = new Date().getTime();
                                const firstMsgTime = new Date(firstMsgSinceOpen.createdAt).getTime();

                                const diffMs = Math.max(0, resolvedAtTimeMs - firstMsgTime);
                                const totalSec = Math.floor(diffMs / 1000);
                                const hours = Math.floor(totalSec / 3600);
                                const minutes = Math.floor((totalSec % 3600) / 60);
                                const seconds = totalSec % 60;

                                if (hours > 0) durationStr = `${hours}h ${minutes}m ${seconds}s`;
                                else if (minutes > 0) durationStr = `${minutes}m ${seconds}s`;
                                else durationStr = `${seconds}s`;
                            }
                        } catch (err) {
                            console.error("Error calculating auto-resolve duration:", err);
                        }

                        // Create resolution record
                        const resolvedAtTime = new Date();
                        const resolveRecord = {
                            userId: resolvedUserId,
                            username: resolvedUserName,
                            chatId: chat.chatId,
                            resolvedAt: resolvedAtTime,
                            durationString: durationStr,
                            _id: new mongoose.Types.ObjectId()
                        };

                        const lastCycleIdx = chat.helpCycles && chat.helpCycles.length > 0
                            ? chat.helpCycles.length - 1
                            : -1;

                        // ── 3. UPDATE METADATA ──
                        // ── 3. TWO-STEP UPDATE PATTERN ──

                        // Step 1: Mongoose update for status and resolvedBy array
                        const setPayload = {
                            status: "resolved",
                            assignedTo: null,
                            originalAssignedTo: null,
                            assistants: [],
                            // pendingRatingCount: (chat.pendingRatingCount || 0) + 1, // REMOVED
                            lastMessageDetails: null
                        };

                        if (lastCycleIdx !== -1 && !chat.helpCycles[lastCycleIdx].resolvedAt) {
                            setPayload[`helpCycles.${lastCycleIdx}.resolvedAt`] = resolvedAtTime;
                            setPayload[`helpCycles.${lastCycleIdx}.resolvedBy`] = resolvedUserId;
                        }

                        const pushPayload = {
                            resolvedBy: resolveRecord
                        };

                        if (originalAssigneeEntry.length > 0) {
                            pushPayload.originalAssigneeHistory = originalAssigneeEntry;
                        }
                        if (chat.assistants && chat.assistants.length > 0) {
                            pushPayload.assistantHistory = chat.assistants;
                        }

                        // Use lean: true to guarantee Step 2 indexing works perfectly
                        const updatedChat = await MetadataModel.findOneAndUpdate(
                            { _id: chat._id, status: { $in: ["pending", "unresolved"] } },
                            { $set: setPayload, $push: pushPayload },
                            { new: true, lean: true }
                        );

                        if (!updatedChat) {
                            continue;
                        }

                        // Step 2: Native Driver update for HelpCycles positional data
                        const db = mongoose.connection.db;
                        const collectionName = MetadataModel.collection.collectionName;

                        try {
                            if (!updatedChat.helpCycles || updatedChat.helpCycles.length === 0) {
                                await db.collection(collectionName).updateOne(
                                    { _id: updatedChat._id },
                                    {
                                        $push: {
                                            helpCycles: {
                                                startedAt: updatedChat.createdAt || resolvedAtTime,
                                                pickedUpAt: null,
                                                pickedUpBy: null,
                                                resolvedAt: resolvedAtTime,
                                                resolvedBy: resolvedUserId || null,
                                                _id: new mongoose.Types.ObjectId()
                                            }
                                        }
                                    }
                                );
                            } else {
                                const lastCycleIdx = updatedChat.helpCycles.length - 1;
                                await db.collection(collectionName).updateOne(
                                    { _id: updatedChat._id },
                                    {
                                        $set: {
                                            [`helpCycles.${lastCycleIdx}.resolvedAt`]: resolvedAtTime,
                                            [`helpCycles.${lastCycleIdx}.resolvedBy`]: resolvedUserId || null
                                        }
                                    }
                                );
                            }
                        } catch (nativeErr) {
                            console.error(`[Auto-Resolve] Native array update error:`, nativeErr);
                        }

                        // Update durationStr if calculated or stored in updatedChat
                        if (updatedChat.durationString) {
                            durationStr = updatedChat.durationString;
                        } else if (updatedChat.resolvedBy && updatedChat.resolvedBy.length > 0) {
                            durationStr = updatedChat.resolvedBy[updatedChat.resolvedBy.length - 1].durationString;
                        }

                        // ── 3b. GLOBAL NOTIFICATION CLEAR ──
                        // Mark all student messages as 'seen' globally to clear unread counts for all agents.
                        await MessageModel.updateMany(
                            { chatId: chat.chatId, senderType: 'student', status: { $ne: 'seen' } },
                            { $set: { status: 'seen', readAt: new Date() } }
                        );


                        // ── 4. INSERT "RESOLVED CONVERSATION" SYSTEM MESSAGE ──
                        // We save the actual duration text so it persists in history!
                        const widgetText = durationStr
                            ? `Your chat is resolved in ${durationStr}`
                            : `Your chat is resolved.`;

                        const resolvedMsg = await MessageModel.create({
                            projectId: project.projectId,
                            chatId: chat.chatId,
                            senderType: 'system',
                            senderId: null,
                            messageType: 'text',
                            message: widgetText,
                            status: 'sent',
                            showRating: false, // NO auto-rating
                            createdAt: resolvedAtTime
                        });

                        // ── 5. BROADCAST SOCKET EVENTS ──
                        if (io) {
                            try {
                                const roomName = `${project.projectId}_${chat.chatId}`;

                                // baseMsgObj for dashboards (uses original formatting)
                                const baseMsgObj = {
                                    ...resolvedMsg.toObject(),
                                    _id: String(resolvedMsg._id),
                                    message: 'Resolved conversation' // Dashboard uses this specific string for UI rendering
                                };

                                // widgetMsgObj for the student widget
                                const widgetMsgObj = {
                                    ...resolvedMsg.toObject(),
                                    _id: String(resolvedMsg._id),
                                    message: widgetText,
                                    showRating: false
                                };

                                // ── 6a. WIDGET: Send rating message ──
                                const widgetMsgToken = encryptMessage(JSON.stringify(widgetMsgObj));
                                io.to(roomName).emit('new_message', { token: widgetMsgToken });

                                // ── 6b. DASHBOARD: Send system message
                                const supportMsgToken = encryptMessage(JSON.stringify(baseMsgObj));
                                io.to(`project_${project.projectId}`).emit('new_message', { token: supportMsgToken });

                                // ── 6c. BROADCAST STATUS CHANGE ──
                                const statusChangePayload = {
                                    chatId: chat.chatId,
                                    projectId: project.projectId,
                                    status: "resolved",
                                    autoResolved: true,
                                    autoUnresolved: false,
                                    assignedTo: null,
                                    originalAssignedTo: null,
                                    assistants: []
                                };
                                const statusChangeToken = encryptMessage(JSON.stringify(statusChangePayload));
                                io.to(roomName).emit("chat_status_changed", { token: statusChangeToken });
                                io.to(`project_${project.projectId}`).emit("chat_status_changed", { token: statusChangeToken });

                            } catch (socketErr) {
                                console.error(`[Auto-Resolve] SOCKET EMISSION FAILED:`, socketErr);
                            }
                        }

                    } catch (chatErr) {
                        console.error(`[Auto-Resolve] Error auto-resolving chat ${chat.chatId}:`, chatErr);
                    }
                }
            }
        } catch (error) {
            console.error("Error in auto-resolve cron job:", error);
        }
    });

};
