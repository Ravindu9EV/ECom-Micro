const express = require('express');
const httpProxy = require('express-http-proxy');
const cors = require(cors);
const helmet = require('helmet');
const rateLimit = require(express-rate-limit);
const ConsulClient = require('../shared/consul-client');
require('dotenv').config();

const app = express();
const PORT = 8080;
const CONSUL_URL = process.env.CONSUL_URL;

const consul= new ConsulClient(CONSUL_URL);

app.use(helmet());
app.use(cors());
app.use(express.json());

//rate limiting
const limiter = rateLimit({
    windowMs: 15 * 60 *1000,
    max: 100
});

app.use('/api/', limiter);

//service cache
const serviceCache = {} 
let lastRefresh = 0;
const CACHE_TTL = 5000;

//get service instances with caching
async function getServiceInstances(serviceName){
    const now = Date.now();
    if(serviceCache[serviceName] && (now - lastRefresh) < CACHE_TTL){
        return serviceCache
    }

    const instances = await consul.getServiceInstances(serviceName);
    serviceCache[serviceName] = instances;
    lastRefresh= now;
    return instances;
}

//Rpund-robin load balancer
const getNextInstance = (instance)=> {
    if(!instance || instances.length === 0) return null;
    
    //filter healthy instances
    const healthy = instances.filter(i => i.healthy);
    if(healthy.length === 0 ) return null;
    
    //round robin
    const key = `rr_${instance[0].serviceName}`;
    if(!global[key]) global[key] = 0;
    
    const instance = healthy[global[key] % healthy.length];
    global[key = (global[key]+1) % healthy.length];
 
    return instance;
}


// Dynamic proxy middleware
const createServiceProxy = (serviceName) => {
    return async (req, res, next) => {
        try{
            const instances = await getServiceInstances(serviceName);

            if(!instances || instances.length === 0){
                console.log(`❌ No healthy instances for ${serviceName}`);
                return res.status(503).json({
                    error: `Service ${serviceName} unavailable`,
                    message: 'No healthy instances found'
                });
            }

            //Load Balance - Round Robin
            const instance = getNextInstance(instances);

            if(!instance) {
                console.log(`❌ No available instance for ${serviceName}`);
                return res.status(503).json({
                    error: `Service ${serviceName} unavailable`,
                    message: 'No available instances'
                });
            }

            const serviceUrl = `http://${instance.address}:${instance.port}`;
            console.log(`🔄 ${serviceName} Routing to: ${instance.id} (${instance.address}:${instance.port})`);
            
            //create proxyqith timeout
            const proxy = httpProxy(serviceUrl, {
                proxyReqPathResolver: (req)=> {
                    return serviceUrl +req.url;
                },
                proxyErrorHandler: (err, res, next) => {
                    console.error(`❌ Proxy error for ${serviceName}:`, err.message);

                    //try another instance if available
                    const remaining = instances.filter(i => i.id !== instance.id && i.healthy);

                    if(remaining.length>0){
                        console.log(`🔄 Trying next instance for ${serviceName}`);
                        const nextInstance = getNextInstance(remaining);
                        if(nextInstance){
                            const nextUrl = `http://${nextInstance.address}:${nextInstance.port}`;
                            console.log(`🔄 Retrying on: ${nextInstance.id}`);
                            const retryProxy = httpProxy(nextUrl, {
                                proxyReqPathResolver: (req) => nextUrl + req.url,
                                timeout: 30000
                            });
                            return retryProxy(req, res, next);
                            
                        }
                        
                    }
                    res.status(503).json({
                        error: `Service ${serviceName} temporarily unavailable`,
                        instance: instance.id
                    });
                },
                timeout: 30000
            });

            proxy(req, res, next);
        }catch(error){
            console.error(`Proxy error for ${serviceName}:`, error.message);
            
            res.status(503).json({
                error: `Service ${serviceName} unavailable`,
                message: error.message
            });
        }
    }
}
//Load balancer info endpoint
app.get('/api/lb-staus', async (req,res) => {
    try{
        const services = [ 'auth-service','product-service', 'inventory-service',
            'order,service', 'payment-service','cart-service'];
        
        const status= {};
        for(const service of  services){
            const healthy = instances ? instances.filter(i => i.healthy) :[];
            status[service] = {
                total: instances ? instances.length : 0,
                healthy: healthy.length,
                instances: instances ? instances.map(i => ({
                    id: i.id,
                    address: i.address,
                    port: i.port,
                    healthy: i.healthy
                })): []
            };
        }
        res.json({
            loadBalancer: 'Round Robin',
            consul: CONSUL_URL,
            services: status,
            timestamp: new Date().toISOString()
        });
    }catch(error){
        res.status(500).json({error: error.message});
    }
});
//health check with service registry status
app.get('/health', async(req, res) =>{
    const services = await consul.getAllServices();

    res.json({
        status: 'OK', 
        timestamp: new Date().toISOString(),
        consul: CONSUL_URL,
        registereServices: Object.keys(services).length,
        loadBalancer: 'Round Robin',
        services: services
    });
});


//Routes
app.use('api/auth', createServiceProxy('auth-service'));
app.use('/api/products', createServiceProxy('product-service'));
app.use('/api/inventory',createServiceProxy('inventory-service'));
app.use('/api/orders', createServiceProxy('order-service'));
api.use('/api/payments', createServiceProxy('payment-service'));
api.use('/api/cart', createServiceProxy('cart-service'));

//root
app.get('/', (req, res) => {
    res.json({
        name: 'E-Commerce Platform API',
        version: '1.0.0',
        serviceDiscovery: 'Consul',
        loadBalancer: 'Round Robin',
        consulUrl: CONSUL_URL,
        endpoints: {
            auth: '/api/auth',
            products: '/api/products',
            inventory: '/api/inventory',
            orders: '/api/orders',
            payments: '/api/payments',
            cart: '/api/cart'
        }
    });
});

// shutdown handler
process.on('SIGTERM', async()=> {
    console.log('Shutting down API Gateway...');
    await consul.deregisterAll();
    process.exit(0);
});

app.listen(PORT, () => {
    console.log(`🛒 API Gateway running on http:localhost:${PORT}`);
    console.log(`📍 Service Registry: ${CONSUL_URL}`);
    
    
})