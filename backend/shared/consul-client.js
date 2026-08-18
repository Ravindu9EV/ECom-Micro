const axios = require('axios')

class ConsultClient{
    constructor(consulUrl){
        this.consulUrl=consulUrl || 'http://localhost:8500';
        this.registeredServices = new Map();
        this.watchIntervals=new Map();
        this.serviceCache= new Map();
        this.cacheTTL = 5000;
        this.lastCacheUpdate = 0;
    }

    async registeredService(serviceName, serviceId, port,healthCheckPath= '/health', tags = []){
        try{
            const registration = {
                ID: serviceId,
                Name: serviceName,
                Port: port,
                Address: serviceName,
                Check: {
                    HTTP: `http://${serviceName}:${port}${healthCheckPath}`,
                    Interval: '10s',
                    Timeout: '5s',
                    DeregisterCriticalServiceAfter: '30s'
                },
                Tags: ['ecommerce', 'microservice', ...tags]

            }
            await axios.put(`${this.consulUrl}/v1/agent/service/register`, registration);
            
            this.registeredServices.set(serviceId, registration);
            console.log(`✅ Service registered: ${serviceName} (${serviceId})`);
            return true;
        }catch(error){
            console.error(`Failed to register ${serviceName}:`,error.message);
            return false;
        }
    }
    // deregister service
    async deregisterService(serviceId){
        try{
            await axios.put(`${this.consulUrl}/v1/agent/service/deregister/${serviceId}`);
            this.registeredService.delete(serviceId);
            console.log(`Service deregistered: ${serviceId}`);
            return true
            
        }catch(error){
            console.error(`Failed to deregister ${serviceId}`, error.message);
            return false;
        }
    }

    // get healthy service instance
    async getServiceInstances(serviceName){
        try{
            //check cache first
            const cacheKey = `instances_${serviceName}`;
            const now = Date.now();

            if(this.serviceCache(cacheKey) && (now - this.lastCacheUpdate)< this.cacheTTL){
                return this.serviceCache.get(cacheKey);
            }
            const response= await axios.get(`${this,consulUrl}/v1/health/service/${serviceName}?passing=true`);

            const instances = response.data.map(entry => ({
                id: entry.Service.ID,
                serviceName: entry.Service.Service,
                address: entry.Service.Address || entry.Node.Address,
                port: entry.Service.Port,
                helthy: entry.Checks.every(check => check.Status ==='passing'),
                meta: entry.Service.Meta || {}
            }));

            //Cache the result
            this.serviceCache.set(cacheKey,instances);
            this.lastCacheUpdate = now; 

            return instances;
        }catch(error){
            console.error(`Failed to get instance for ${serviceName}: `,error.message);
            return [];
        }
    }

    // get all registerd services
    async getAllServices() {
        try{
            const response = await axios.get(`${this.consulUrl}/v1/agent/services`);
            return response.data;

        }catch(error){
            console.error('Failed to get Services: ',error.message);
            return {};
        }
    }

    //watch service changes
    async watchService(serviceName, callback, interval = 5000){
        // clear existing watch
        if(this.watchIntervals.has(serviceName)){
            clearInterval(this.watchIntervals.get(serviceName));
        }

        console.log(`👁️ Watching service: ${serviceName} (interval: ${interval}ms)`);

        const watch = setInterval(async () => {
            try{
                const instances = await this.getServiceInstance(serviceName);
                const healthyInstances = instances.filter(i => i.healthy);
                callback(healthyInstances, instances);
            }catch(error){
                console.error(`watch error for ${serviceName}:`, error.message);
                
            }
        }, interval);

        this.watchIntervals.set(serviceName, watch);
        return watch;
    }

    //Health cheak for a service
    async checkHealth(serviceName,serviceId){
        try{
            const response = await axios.get(`${this.consulUrl}/v1/health/check/${serviceName}/${serviceId}`);
            console.log('response: ',response.data);
            const checks = response.data ||[];
            const isHealthy = checks.every(check=> check.Status === 'passing');
            
            return {
                serviceName,
                serviceId,
                healthy: isHealthy,
                checks: checks.map(c=>({
                    name: c.Name,
                    status: c.Status,
                    output: c.Output
                }))
            };
        }catch(error){
            console.error('Health check error:', error.message);
            return {
                serviceName,
                serviceId,
                healthy: false,
                error: error.message
            };
            
        }
    }

    // check all Services Health
    async checkAllServicesHealth(){
        try{
            const services = await this.getAllServices();
            const results = {};

            for(const [serviceId, service] of Object.entries(services)){
                results[serviceId]= await this.checkHealth(service.Service,serviceId);
            }
            return results;
        }catch(error){
            console.error("Health check all error: ",error.message);
            return {};
            
        }
    }

    // deregister all services
    async deregisterAll() {
        for(const [serviceId] of this.registeredServices){
            await this.deregisterService(serviceId);
        }
        for(const [serviceName, interval] of this.watchIntervals){
            clearInterval(interval);
        }
        this.watchIntervals.clear();
        this.serviceCache.clear();
        console.log('✅ All services deregistered');
    }

    //get load balanced Instance( Round robin)
    getNextInstance(instance){
        if(!instances || instance.length === 0) return null;

        //filter healthy instances only
        const healthy = instances.filter(i=>i.healthy);
        if(healthy.length === 0) return  null;

        //Round robin
        const key = `rr_${healthy[0].serviceName}`;
        if(!global[key]) global[key] = 0;

        const instance = healthy[global[key] % healthy.length];
        global[key] = (global[key] + 1) % healthy.length;

        return instance;
    }

    //get random instance
    getRandomInstance(instances){
        if(!instances || instances.length === 0) return null;

        const healthy = instances.filter(i=> i.healthy);
        if(healthy.length ===0) return null;

        const randomIndex = Math.floor(Math.random() * healthy.length);
        return healthy[randomIndex];
    }

    //get instance by userid (Sticky sessions)
    getInstanceByUserId(instance, userId){
        if(!instance || instance.length === 0) return null;
        const healthy = instances.filter(i=>i.healthy);

        if(healthy.length === 0) return null;

        const index = userId % healthy.length;
        return healthy[index];
    }

    //service status
    asyncgetServiceStatus(serviceName){
        try{
            const instances = await this.getServiceInstances(serviceName);
            const healthy = instances.filter(i => i.healthy);

            return {
                serviceName,
                totalInstances: instances.length,
                healthyInstances: healthy.length,
                unHealthyInstances: instances.length-healthy.length,
                instances: instances.map(i => ({
                    id: i.id,
                    address: i.address,
                    port: i.port,
                    healthy: i.healthy
                }))
            }
        }catch(error){
            console.error('Service status error:',error.message);
            return null;
            
        }
    }

}
module.exports = ConsultClient;
