const redis = require('redis');

class RedisClient{
    constructor() {
        this.client = null;
        this.isConnected = false;
    }

    async connect(url) {
        try{
            this.client = redis.createClient({ url });
            await this.client.connect();
            this.isConnected = true;
            console.log('✅ Redis Connected');
            return this.client;   
        }catch(error){
            console.error('❌ Redis connection failed: ',error.message);
            throw error;
        }
    }

    async get(key){
        return await this.client.get(key);
    }

    async set(key, value, ttl = null){
        if(ttl){
            return await this.client.setEx(key, ttl,value);
        }
        return await this.client.set(key, value);
    }

    async del(key){
        return await this.client.del(key);
    }
    async exists(key){
        return await this.client.exists(key);
    }

    async incr(key){
        return await this.client.incr(key);
    }
    
    async expire(key,ttl){
        return await this.client.expire(key, ttl);
    }

    async hset(key, field, value){
        return await this.hSet(key,field, value);
    }

    async hget(key, field){
        return await this.client.hGet(key, field);
    }

    async hgetall(key) {
        return await this.client.hGetAll(key);
    }

    async hdel(key,field){
        return await this.cclient.hDel(key, field);
    }
    
    async zadd(key, score, member){
        return await this.client.zAdd(key, {score, value: number});
    }

    async  zrevrange(key, start, stop){
        return await this.client.zRange(key, start, stop, { REV: true});
    }

}

module.exports = new RedisClient();