const cron = require('node-cron');
const logger = require('./logger');
const config = require('./config');
const SyncEngine = require('./sync-engine');

class Scheduler {
    constructor() {
        this.syncEngine = new SyncEngine();
        this.cronJob = null;
        this.isRunning = false;
        this.stats = {
            totalRuns: 0,
            successfulRuns: 0,
            failedRuns: 0,
            lastRun: null,
            nextRun: null,
            averageDuration: 0
        };
        
        logger.info('Scheduler initialisiert', { 
            interval: config.sync.interval 
        });
    }

    /**
     * Startet den Scheduler
     */
    start() {
        if (this.isRunning) {
            logger.warning('Scheduler läuft bereits');
            return;
        }

        // Validiere Cron-Expression
        if (!cron.validate(config.sync.interval)) {
            logger.failure('Ungültige Cron-Expression', { 
                interval: config.sync.interval 
            });
            throw new Error(`Ungültige Cron-Expression: ${config.sync.interval}`);
        }

        logger.info('🕒 Starte Scheduler...', { 
            interval: config.sync.interval 
        });

        // Erstelle Cron-Job
        this.cronJob = cron.schedule(config.sync.interval, async () => {
            await this.runScheduledSync();
        }, {
            scheduled: false,
            timezone: 'Europe/Berlin'
        });

        // Starte den Job
        this.cronJob.start();
        this.isRunning = true;
        
        // Berechne nächsten Ausführungszeitpunkt
        this.updateNextRunTime();
        
        logger.success('Scheduler gestartet', { 
            nextRun: this.stats.nextRun 
        });

        // Führe IMMER eine initiale Synchronisation beim Start durch
        logger.info('🚀 Führe initiale Synchronisation beim Start durch...');
        setTimeout(() => {
            this.runScheduledSync().then(() => {
                logger.info('🔄 Scheduler läuft jetzt regulär nach Zeitplan');
            }).catch(error => {
                logger.warning('⚠️  Initiale Synchronisation hatte Probleme, Scheduler läuft trotzdem weiter', {
                    error: error.message
                });
            });
        }, 3000); // 3 Sekunden Verzögerung für sauberen Start
    }

    /**
     * Stoppt den Scheduler
     */
    stop() {
        if (!this.isRunning) {
            logger.warning('Scheduler läuft nicht');
            return;
        }

        logger.info('🛑 Stoppe Scheduler...');
        
        if (this.cronJob) {
            this.cronJob.stop();
            this.cronJob.destroy();
            this.cronJob = null;
        }
        
        this.isRunning = false;
        
        logger.success('Scheduler gestoppt');
    }

    /**
     * Führt eine geplante Synchronisation durch
     */
    async runScheduledSync() {
        const startTime = Date.now();
        const isInitialRun = this.stats.totalRuns === 0;
        
        try {
            if (isInitialRun) {
                logger.info('🚀 Initiale Synchronisation wird gestartet...');
            } else {
                logger.info('⏰ Geplante Synchronisation wird gestartet...');
            }
            
            // Prüfe ob bereits eine Synchronisation läuft
            if (this.syncEngine.isRunning) {
                logger.warning('Synchronisation läuft bereits, überspringe geplante Ausführung');
                return;
            }

            this.stats.totalRuns++;
            this.stats.lastRun = new Date();
            
            // Führe Synchronisation durch
            const syncStats = await this.syncEngine.startSync();
            
            this.stats.successfulRuns++;
            
            // Aktualisiere Durchschnittsdauer
            const duration = Date.now() - startTime;
            this.updateAverageDuration(duration);
            
            if (isInitialRun) {
                logger.success('✅ 🚀 Initiale Synchronisation erfolgreich abgeschlossen', {
                    duration: `${(duration / 1000).toFixed(2)}s`,
                    uploaded: syncStats.uploadedFiles,
                    deleted: syncStats.deletedFiles,
                    errors: syncStats.errors
                });
            } else {
                logger.success('✅ ⏰ Geplante Synchronisation erfolgreich abgeschlossen', {
                    duration: `${(duration / 1000).toFixed(2)}s`,
                    uploaded: syncStats.uploadedFiles,
                    deleted: syncStats.deletedFiles,
                    errors: syncStats.errors
                });
            }

            // Aktualisiere nächsten Ausführungszeitpunkt
            this.updateNextRunTime();
            
        } catch (error) {
            this.stats.failedRuns++;
            
            logger.failure('❌ Geplante Synchronisation fehlgeschlagen', {
                error: error.message,
                duration: `${((Date.now() - startTime) / 1000).toFixed(2)}s`
            });

            // Bei kritischen Fehlern könnte man hier den Scheduler pausieren
            if (this.shouldPauseOnError(error)) {
                logger.warning('⚠️  Pausiere Scheduler aufgrund kritischer Fehler für 10 Minuten');
                this.pauseTemporarily(10 * 60 * 1000); // 10 Minuten
            }
        }
    }

    /**
     * Führt eine manuelle Synchronisation durch
     */
    async runManualSync() {
        logger.info('🔧 Manuelle Synchronisation wird gestartet...');
        
        try {
            const syncStats = await this.syncEngine.startSync();
            
            logger.success('✅ Manuelle Synchronisation abgeschlossen', {
                uploaded: syncStats.uploadedFiles,
                deleted: syncStats.deletedFiles,
                errors: syncStats.errors
            });
            
            return syncStats;
            
        } catch (error) {
            logger.failure('❌ Manuelle Synchronisation fehlgeschlagen', {
                error: error.message
            });
            throw error;
        }
    }

    /**
     * Pausiert den Scheduler temporär
     * @param {number} duration - Pause in Millisekunden
     */
    pauseTemporarily(duration) {
        if (!this.isRunning) {
            return;
        }

        this.cronJob.stop();
        
        setTimeout(() => {
            if (this.isRunning) {
                this.cronJob.start();
                logger.info('Scheduler nach Pause wieder aktiviert');
                this.updateNextRunTime();
            }
        }, duration);
    }

    /**
     * Prüft ob bei einem Fehler pausiert werden soll
     * @param {Error} error - Der aufgetretene Fehler
     */
    shouldPauseOnError(error) {
        const criticalErrors = [
            'ENOTFOUND', // DNS-Fehler
            'ECONNREFUSED', // Verbindung abgelehnt
            'ETIMEDOUT', // Timeout
            'Authentication failed' // Authentifizierung fehlgeschlagen
        ];
        
        return criticalErrors.some(criticalError => 
            error.message.includes(criticalError)
        );
    }

    /**
     * Aktualisiert die durchschnittliche Ausführungsdauer
     * @param {number} duration - Aktuelle Dauer in ms
     */
    updateAverageDuration(duration) {
        if (this.stats.averageDuration === 0) {
            this.stats.averageDuration = duration;
        } else {
            // Gewichteter Durchschnitt (70% alter Wert, 30% neuer Wert)
            this.stats.averageDuration = (this.stats.averageDuration * 0.7) + (duration * 0.3);
        }
    }

    /**
     * Aktualisiert den nächsten Ausführungszeitpunkt
     */
    updateNextRunTime() {
        // Das ist eine vereinfachte Implementierung
        // In einer produktiven Anwendung würde man eine bessere Cron-Parser verwenden
        try {
            // Grobe Schätzung basierend auf der Cron-Expression
            const now = new Date();
            const interval = config.sync.interval;
            
            if (interval.startsWith('*/')) {
                // Minuten-basierte Intervalle (z.B. */15 * * * *)
                const minutes = parseInt(interval.match(/\*\/(\d+)/)[1]);
                const nextRun = new Date(now.getTime() + (minutes * 60 * 1000));
                this.stats.nextRun = nextRun;
            } else {
                // Für komplexere Cron-Expressions
                this.stats.nextRun = new Date(now.getTime() + (15 * 60 * 1000)); // Default: 15 min
            }
        } catch (error) {
            logger.debug('Konnte nächsten Ausführungszeitpunkt nicht berechnen', { 
                error: error.message 
            });
        }
    }

    /**
     * Gibt aktuelle Statistiken zurück
     */
    getStats() {
        return {
            ...this.stats,
            isRunning: this.isRunning,
            currentSyncRunning: this.syncEngine.isRunning,
            interval: config.sync.interval
        };
    }

    /**
     * Gibt detaillierte Statusinformationen zurück
     */
    getStatus() {
        const schedulerStats = this.getStats();
        const syncStats = this.syncEngine.getStats();
        
        return {
            scheduler: schedulerStats,
            lastSync: syncStats,
            health: {
                isHealthy: this.isRunning && schedulerStats.failedRuns < 3,
                uptime: this.stats.totalRuns > 0 ? Date.now() - this.stats.lastRun?.getTime() : 0,
                successRate: this.stats.totalRuns > 0 ? 
                    ((this.stats.successfulRuns / this.stats.totalRuns) * 100).toFixed(2) + '%' : 
                    'N/A'
            }
        };
    }

    /**
     * Neustarten des Schedulers mit neuer Konfiguration
     */
    restart() {
        logger.info('🔄 Starte Scheduler neu...');
        
        this.stop();
        
        // Kurz warten bevor Neustart
        setTimeout(() => {
            this.start();
        }, 1000);
    }
}

module.exports = Scheduler;
