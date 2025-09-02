const winston = require('winston');
const path = require('path');
const fs = require('fs');
const config = require('./config');

// Logs Ordner erstellen falls nicht vorhanden
const logDir = path.dirname(config.logging.file);
if (!fs.existsSync(logDir)) {
    fs.mkdirSync(logDir, { recursive: true });
}

const logger = winston.createLogger({
    level: config.logging.level,
    format: winston.format.combine(
        winston.format.timestamp({
            format: 'YYYY-MM-DD HH:mm:ss'
        }),
        winston.format.errors({ stack: true }),
        winston.format.json()
    ),
    defaultMeta: { service: 'webdav-sync' },
    transports: [
        // Datei-Logging
        new winston.transports.File({
            filename: config.logging.file,
            maxsize: 10485760, // 10MB
            maxFiles: 5,
            tailable: true
        }),
        
        // Konsole-Logging mit schönerer Formatierung
        new winston.transports.Console({
            format: winston.format.combine(
                winston.format.colorize(),
                winston.format.simple(),
                winston.format.printf(({ timestamp, level, message, service, ...meta }) => {
                    const metaStr = Object.keys(meta).length ? JSON.stringify(meta) : '';
                    return `${timestamp} [${service}] ${level}: ${message} ${metaStr}`;
                })
            )
        })
    ],
    exceptionHandlers: [
        new winston.transports.File({ filename: path.join(logDir, 'exceptions.log') })
    ],
    rejectionHandlers: [
        new winston.transports.File({ filename: path.join(logDir, 'rejections.log') })
    ]
});

// Hilfsfunktionen für bessere Lesbarkeit
logger.success = (message, meta = {}) => {
    logger.info(`✅ ${message}`, meta);
};

logger.warning = (message, meta = {}) => {
    logger.warn(`⚠️  ${message}`, meta);
};

logger.failure = (message, meta = {}) => {
    logger.error(`❌ ${message}`, meta);
};

logger.progress = (message, meta = {}) => {
    logger.info(`🔄 ${message}`, meta);
};

module.exports = logger;
