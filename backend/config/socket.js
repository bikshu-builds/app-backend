import { Server } from "socket.io";

export const initializeSocket = (server) => {
    const io = new Server(server, {
        cors: {
            origin: process.env.chatte_url,
            methods: ["GET", "POST"],
            credentials: true,
        },
        pingTimeout: 60000, // 60 seconds
        pingInterval: 25000, // 25 seconds
    });

    return io;
};
