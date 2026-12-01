-- U06: channels of firms that lost the offer close when another deal reaches AGREED.
ALTER TABLE "Channel" ADD COLUMN "closedAt" TIMESTAMP(3);
