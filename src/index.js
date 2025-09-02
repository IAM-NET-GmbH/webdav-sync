#!/usr/bin/env node

const logger = require('./logger');
const config = require('./config');
const Scheduler = require('./scheduler');

class WebDAVSyncApp {
    constructor() {
        this.scheduler = new Scheduler();
        this.isShuttingDown = false;
        
        // Signal-Handler für sauberes Beenden
        this.setupSignalHandlers();
        
        logger.info('📦 WebDAV-Sync Anwendung initialisiert');
    }

    /**
     * Startet die Anwendung
     */
    async start() {
        try {
            logger.info('🚀 Starte WebDAV-Sync Anwendung...');
            
            // Zeige Konfiguration (ohne Passwörter)
            this.logConfiguration();
            
            // Teste Verbindungen beim Start
            await this.testConnections();
            
            // Starte Scheduler
            this.scheduler.start();
            
            logger.success('✨ WebDAV-Sync Anwendung erfolgreich gestartet!');
            logger.info('Die Anwendung läuft jetzt im Hintergrund...');
            logger.info('Verwenden Sie Strg+C zum Beenden');
            
            // Status-Reporter starten
            this.startStatusReporter();
            
        } catch (error) {
            logger.failure('Fehler beim Starten der Anwendung', { 
                error: error.message 
            });
            process.exit(1);
        }
    }

    /**
     * Beendet die Anwendung sauber
     */
    async stop() {
        if (this.isShuttingDown) {
            return;
        }
        
        this.isShuttingDown = true;
        
        logger.info('🛑 Beende WebDAV-Sync Anwendung...');
        
        try {
            // Stoppe Scheduler
            this.scheduler.stop();
            
            logger.success('✅ Anwendung erfolgreich beendet');
            process.exit(0);
            
        } catch (error) {
            logger.failure('Fehler beim Beenden der Anwendung', { 
                error: error.message 
            });
            process.exit(1);
        }
    }

    /**
     * Testet alle Verbindungen beim Start
     */
    async testConnections() {
        logger.progress('Teste Verbindungen...');
        
        try {
            // Verwende SyncEngine für einheitliche Verbindungstests
            const testEngine = new (require('./sync-engine'))();
            await testEngine.testConnections();
            
        } catch (error) {
            logger.failure('Verbindungstest fehlgeschlagen', { 
                error: error.message 
            });
            throw error;
        }
    }

    /**
     * Zeigt die aktuelle Konfiguration (ohne Passwörter)
     */
    logConfiguration() {
        logger.info('📋 Aktuelle Konfiguration:');
        logger.info(`   WebDAV URL: ${config.webdav.url}`);
        if (config.webdav.username) {
            logger.info(`   WebDAV Benutzer: ${config.webdav.username}`);
        } else {
            logger.info(`   WebDAV Authentifizierung: Anonym`);
        }
        logger.info(`   FTPS Host: ${config.ftps.host}:${config.ftps.port}`);
        logger.info(`   FTPS Benutzer: ${config.ftps.username}`);
        logger.info(`   FTPS Zielverzeichnis: ${config.ftps.targetDir}`);
        logger.info(`   Synchronisations-Interval: ${config.sync.interval}`);
        
        if (config.sync.syncFolders && config.sync.syncFolders.length > 0) {
            logger.info(`   📂 Folder-Filter: ${config.sync.syncFolders.join(', ')}`);
            logger.info(`   📂 Andere Ordner werden nur angelegt (leer)`);
        } else {
            logger.info(`   📂 Folder-Filter: Deaktiviert (alle Ordner)`);
        }
        
        logger.info(`   Verwaiste Dateien löschen: ${config.sync.deleteOrphanedFiles}`);
        logger.info(`   Max. gleichzeitige Übertragungen: ${config.sync.maxConcurrentTransfers}`);
        logger.info(`   Log-Level: ${config.logging.level}`);
    }

    /**
     * Startet den Status-Reporter für periodische Updates
     */
    startStatusReporter() {
        // Alle 30 Minuten einen Status-Report ausgeben
        setInterval(() => {
            if (!this.isShuttingDown) {
                this.reportStatus();
            }
        }, 30 * 60 * 1000); // 30 Minuten
        
        // Ersten Status-Report nach 5 Minuten
        setTimeout(() => {
            if (!this.isShuttingDown) {
                this.reportStatus();
            }
        }, 5 * 60 * 1000); // 5 Minuten
    }

    /**
     * Gibt einen Status-Report aus
     */
    reportStatus() {
        const status = this.scheduler.getStatus();
        
        logger.info('📊 Status-Report:', {
            schedulerRunning: status.scheduler.isRunning,
            totalRuns: status.scheduler.totalRuns,
            successfulRuns: status.scheduler.successfulRuns,
            failedRuns: status.scheduler.failedRuns,
            successRate: status.health.successRate,
            lastRun: status.scheduler.lastRun,
            nextRun: status.scheduler.nextRun,
            lastSyncStats: {
                uploadedFiles: status.lastSync.uploadedFiles,
                deletedFiles: status.lastSync.deletedFiles,
                skippedFiles: status.lastSync.skippedFiles,
                errors: status.lastSync.errors
            }
        });
    }

    /**
     * Signal-Handler für sauberes Beenden
     */
    setupSignalHandlers() {
        const signals = ['SIGINT', 'SIGTERM', 'SIGUSR2'];
        
        signals.forEach(signal => {
            process.on(signal, async () => {
                logger.info(`Signal ${signal} empfangen`);
                await this.stop();
            });
        });

        // Unbehandelte Exceptions
        process.on('uncaughtException', (error) => {
            logger.failure('Unbehandelte Exception', { 
                error: error.message,
                stack: error.stack 
            });
            process.exit(1);
        });

        // Unbehandelte Promise-Rejections
        process.on('unhandledRejection', (reason, promise) => {
            logger.failure('Unbehandelte Promise Rejection', { 
                reason: reason?.toString(),
                promise: promise?.toString() 
            });
            process.exit(1);
        });
    }

    /**
     * Behandelt Command-Line-Argumente
     */
    static handleCommandLine() {
        const args = process.argv.slice(2);
        
        if (args.includes('--help') || args.includes('-h')) {
            console.log(`
WebDAV-Sync - Synchronisiert WebDAV Inhalte mit Hetzner Storagebox

Verwendung:
  webdav-sync                 Startet die Anwendung (mit initialer Synchronisation)
  webdav-sync --sync-now      Startet mit sofortiger Synchronisation (wie normal)
  webdav-sync --test          Testet beide Verbindungen (WebDAV + FTPS)
  webdav-sync --test-ftps     Testet nur FTPS-Verbindung
  webdav-sync --manual        Führt eine manuelle Synchronisation durch und beendet
  webdav-sync --status        Zeigt Status-Informationen
  webdav-sync --help          Zeigt diese Hilfe

Hinweis: Die Anwendung führt beim Start automatisch eine Synchronisation durch,
         bevor der regelmäßige Timer (SYNC_INTERVAL) startet.

Konfiguration:
  Erstellen Sie eine .env Datei basierend auf .env.example
  
Logging:
  Logs werden in '${config.logging.file}' geschrieben
  
Für den Service-Betrieb mit NSSM:
  nssm install WebDAVSync node src/index.js
            `);
            process.exit(0);
        }

        return {
            syncNow: args.includes('--sync-now'),
            testOnly: args.includes('--test'),
            testFtpsOnly: args.includes('--test-ftps'),
            manualSync: args.includes('--manual'),
            showStatus: args.includes('--status')
        };
    }
}

// Haupt-Einstiegspunkt
async function main() {
    const options = WebDAVSyncApp.handleCommandLine();
    const app = new WebDAVSyncApp();

            if (options.testOnly) {
        logger.info('🧪 Teste beide Verbindungen...');
        try {
            await app.testConnections();
            logger.success('✅ Verbindungstest erfolgreich');
            process.exit(0);
        } catch (error) {
            logger.warning('⚠️  Verbindungstest mit Fehlern abgeschlossen');
            logger.info('💡 Dies ist normal wenn WebDAV nur im lokalen Netzwerk erreichbar ist');
            process.exit(0);
        }
    }

    if (options.testFtpsOnly) {
        logger.info('🧪 Teste nur FTPS-Verbindung...');
        const FTPSClient = require('./ftps-client');
        const ftpsClient = new FTPSClient();
        try {
            const success = await ftpsClient.testConnection();
            if (success) {
                logger.success('✅ FTPS-Verbindungstest erfolgreich');
            } else {
                logger.failure('❌ FTPS-Verbindungstest fehlgeschlagen');
            }
            process.exit(success ? 0 : 1);
        } catch (error) {
            logger.failure('❌ FTPS-Verbindungstest fehlgeschlagen', { error: error.message });
            process.exit(1);
        }
    }

    if (options.manualSync) {
        logger.info('🔧 Führe manuelle Synchronisation durch...');
        try {
            await app.scheduler.runManualSync();
            logger.success('✅ Manuelle Synchronisation abgeschlossen');
            process.exit(0);
        } catch (error) {
            logger.failure('❌ Manuelle Synchronisation fehlgeschlagen', { 
                error: error.message 
            });
            process.exit(1);
        }
    }

    if (options.showStatus) {
        const status = app.scheduler.getStatus();
        console.log('📊 WebDAV-Sync Status:');
        console.log(JSON.stringify(status, null, 2));
        process.exit(0);
    }

    // Normal-Modus: Starte die Anwendung
    await app.start();
}

// Exportiere für Tests
module.exports = WebDAVSyncApp;

// Führe main() aus wenn direkt aufgerufen
if (require.main === module) {
    main().catch(error => {
        logger.failure('Kritischer Fehler beim Start', { 
            error: error.message,
            stack: error.stack 
        });
        process.exit(1);
    });
}
