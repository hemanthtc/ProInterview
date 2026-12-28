import mongoose, { Schema, Document, Model } from "mongoose";

export interface ICommunityPresence extends Document {
    identifier: string;
    publicId: string;
    displayName: string;
    roomSlug?: string;
    lastSeen: Date;
}

const CommunityPresenceSchema = new Schema(
    {
        identifier: { type: String, required: true, unique: true, lowercase: true, trim: true },
        publicId: { type: String, required: true, index: true },
        displayName: { type: String, required: true },
        roomSlug: { type: String, required: false },
        // Auto-expire stale presence docs after 5 minutes
        lastSeen: { type: Date, required: true, default: Date.now, index: { expires: 300 } },
    },
    {
        collection: "communitypresence",
    }
);

const CommunityPresence =
    (mongoose.models.CommunityPresence as Model<ICommunityPresence>) ||
    mongoose.model<ICommunityPresence>("CommunityPresence", CommunityPresenceSchema);

export default CommunityPresence;
