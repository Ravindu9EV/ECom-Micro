const express = require('express');
const {pool, Pool} = require('pg');
const redis = require('redis');
const amqp=require('amqp');
const { v4: uuidv4 } = require('uuid');
const jwt = require('jsonwebtoken');
const ConsulClient = require('../../shared/consul-client');
require('dotenv').config();

const app = express();

const PORT = process.env.SERVICE_PORT;
const SERVICE_NAME = process.env.SERVICE_NAME;
const JWT_SECRET = process.env.JWT_SECRET;

app.use(express.json());

//initialize consul
const consul = new ConsulClient(process.env.CONSUL_URL);

//DB
const pool= new Pool({
    connectionString: process.env.DATABASE_URL
});

//redis
const redisClient = redis.createClient({
    url: process.env.REDIS_URL
});
redisClient.on('error', (err) => console.error('Redis Error:',err));
redisClient.connect();

//RabbitMQ

let channel;
const connectRabbitMQ = async () => {
    try{
        const connection = await amqp.connect(process.env.RABBITMQ_URL);
        channel = await connection.createChannel();
        await channel.assertQueue('product_created');
        await channel.assertQueue('product_updated');
        await channel.assertQueue('product_deleted');
        console.log('Product Serviceconnected to RabbitMQ');
        
    }catch(error){
        console.error('RabbitMQ connection errror: ', error);
        setTimeout(connectRabbitMQ, 5000);
    }

}

connectRabbitMQ();

//----------Auth middleware
const authenticate = (req, res, next) => {
    try{
        const authHeader = req.headers.authorization;
        if(!authHeader){
            return res.status(401).json({ error: 'No token provided' });
        }

        const token = authHeader.split(' ')[1];
        const decode = jwt.verify(token, JWT_SECRET);
        req.user = decode;
        next();

    }catch(error){
        return res.status(401).json({ errror: 'Invalid token'});
    }
};

//----------Healh check

app.get('/health', (req,res)=> {
    res.json({
        status: 'OK',
        service: SERVICE_NAME,
        port: PORT,
        instance: process.env.HOSTNAME,
        timestamp: new Date().toISOString()
    });
});

//--------create product-----------

app.post('/api/products', authenticate, async (req,res)=> {
    try {
        if(req.user.role !== 'admin'){
            return res.status(403).json({ error: 'Admin access required'});
        }
        const {name, description, price,category,stock, images} = req.body;

        if(!name || !price){
            return res.status(400).json({error: 'Namea and price are requierd'});
        }

        const productId = uuidv4();
        constresult = await query(`INSERT INTO products (id, name, desctiption, price, stock, images)
             VALUES ($1,$2,$3,$4,$5,$6, $7) RETURNING *`,

            [productId, name, description,price,category,stock || 0, images || []]);

            const product = result.rows[0];
            await redisClient.setEx(`product:${productId}`, 3600,JSON.stringify(product));

            if(channel){
                channel.sendToQueue('product_created', Buffer.from(JSON.stringify({
                    productId,name,price,category,stock
                })));
            }
            res.status(201).json(product);
    } catch (error) {
        console.error('Create product error:', error);
        res.status(500).json({error: 'Failed to create product'});
        
    }
});


//----------------get all product-----------
app.get('/api/products',async(req,res)=> {
    try{
        const { page = 1, limit =20, category,sort } = req.query;
        const cacheKey = `products:${page}:${limit}:${category || 'all'} :${sort || 'default'}`;

        const cached = await redisClient.get(cacheKey);
        if(cached){
            return res.json(JSON.parse(cached))
        }

        const offset = (page - 1)*limit;

        let query = 'SELECT * FROM products';
        const params = [];
        let paramCount = 1;

        if(category){
            query +=`WHERE category = $${paramCount}`;
            params.push(category);
            paramCount++;
        }
        if(sprt=== 'price_asc'){
            query += `ORDER BY price ASC`;
        }else if(sort === 'price_desc'){
            query += `ORDER BY price DESC`;
        }else{
            query += `ORDER BY created_at DESC`;
        }

        query += `LIMIT $${paramCount} OFFSET $${paramCount + 1}`;
        params.push(limit,offset);

        const result = await pool.query(query, params);
        const constResult = await pool.query(
            'SELECT COUNT(*) FROM products' + (category ? 'WHERE category = $1' : ''),category ? [category] : []
        );

        const response = {
            products: result.rows,
            pagination: {
                page: parseInt(page),
                limit: parseInt(limit),
                total: parseInt(countResult.rows[0].count),
                pages: Math.ceil(parseInt(countResult.rows[0].count) / limit)
            },
            instance: process.env.HOSTNAME || 'unknown'
        };
        await redisClient.setEx(cacheKey, 300,JSON.stringify(response));

        res.json(response);
    }catch(error){
       console.error('Get products error: ',error);
       res.status(500).json({ error: 'Failed to get products' });
    }

});

//----------get product by id-----------
app.get('/api/products/:id', async(req,res) => {
     try{
            const { id } = req.params;

            const cached =  await redisClient.get(`product:${id}`);
            if(cached){
                return res.json(JSON.parse(cached));
            }
            const result = await pool.query('SE;ECT * FROM products WHERE id = $1', [id]);

            if(result.rows.length === 0){
                return res.status(404).json({error: 'Product not found'});
            }

            const product = result.rows[0];
            await redisClient.setEx(`product:${id}`, 3600,JSON.stringify(product));

            res.json({
                ...product,
                instance: process.env.HOSTNAME || 'unknown'
            });
        }catch(error){
            console.error('Get product error:', error);
            res.status(500).json({ error: 'Failed toget product'});
        }
});


app.put('/api/products/:id', authenticate,async( req, res) => {
    try{
        if(req.user.role !== 'admin') {
            return res.status(403).json({ error: 'Admin access required'});
        }

        const { id } = req.params;
        const { name, description, price, category, stock, images }= req.body;

        const result = await pool.query(
            `UPDATE products
            SET name =COALESCE($1, name),
                description = COALESCE($2, description),
                price = COALESCE($3, price),
                category = COALESCE($4, category),
                stock = COALESCE($5, stock),
                images = COALESCE($6, images),
                updated_at = NOW()
            WHERE id = $7 RETURNING *`,
            [name, description, price, category,stock,images,id]
        );

        if(result.rows.length === 0 ){
            return res.status(404).json({ error: 'Product not found'});
        }

        const product = result.rows[0];

        await redisClient.setEx(`product:${id}`, 3600,JSON.stringify(product));

        const keys = await redisClient.client.keys('products:*');
        for(const key of keys){
            await redisClient.del(key);
        }
        if(channel){
            channel.sendToQueue('product_updated',Buffer.from(JSON.stringify({
                productId: id,
                name,
                price,
                stock
            })));
        
        }
        res.json(product);
    }catch(error){
        console.error('Update product error:',error);
        res.status(500).json({ error: 'Failed to update product'});
        
    }
});

//--------Delete product----------
app.delete('/api/products/:id',authenticate, async (req, res) => {
    try{
        if(req.user.role !== 'admin'){
            return res.status(403).json({error: 'Admin acccess required'});
        }

        const { id } = req.params;

        const result = await pool.query('DELETE FROM products WHERE id = $1 RETURNING *',[id]);

        if(result.rows.length === 0 ){
            return res.status(404).json({ error: 'Product not found'});

        }
        await redisClient.del(`product:${id}`);

        const keys = await redisClient.client.keys('products:*');
        for (const key of keys){
            await redisClient.del(key);
        }

        if(channel){
            channel.sendToQueue('product_deleted', Buffer.from(JSON.stringify({
                productId: id
            })));
        }

        res.json({ message: 'Product deleted successfully'});
    }catch(error){
        console.error('Delete product error:', error);
        res.status(500).json({ error: 'Failed to delete product'});
    }
});


//---------------search-------
app.get('/api/products/search/:query', async(req, res) => {
    try {
        const { query } = req.params;
        const cacheKey = `search:${query}`;

        const cached = await redisClient.get(cacheKey);
        if(cached){
            return res.json(JSON.parse(cached));
        }

        const result = await pool.query(
            `SELECT * FROM products 
            WHERE name ILIKE $1 OR description ILKIE $1 ORDER BY created_at DESC`,
            [`%${query}%`]
        );

        await redisClient.setEx(cacheKey, 600, JSON.stringify(result.rows));
        res.json(result.rows);

    } catch (error) {
        console.error('Search error:', error);
        res.status(500).json({ error: 'Failed tosearch products'});
        
    }
});

//---------get categories------------
app.get('/api/products/categories', async (req, res) => {
    try{
        const cacheKey = 'categories';

        const cached = await redisClient.get(cacheKey);
        if(cached){
            return res.json(JSON.parse(cached));
        }

        const result = await pool.query(
            'SE;ECT DISTINCT category FROM products WHERE category IS NOT NULL ORDER BY category'
        );

        const categories = result.rows.map(row => row.category);
        await redisClient.setEx(cacheKey, 3600,JSON.stringify(categories));

        res.json(categories);
    }catch(error){
        console.error('Get categories error:',error);
        res.status(500).json({error: 'Failed to get categories'});
        
    }


    
});


//------------Init DB-----------
const initDB = async()=>{
    try{
        await pool.query(`
            CREATE TABLE IF NOT EXISTS products(
                id UUID PRIMARY KEY,
                name VARCHAR(255) NOT NULL,
                description TEXT,
                price DECIMAL(10, 2) NOT NULL,
                category VARCHAR(100),
                stock  INTEGER DEFAULT 0,
                images TEXT[],
                created_at TIMESTAMP DEAFAULT NOW(),
                updated_at TIMESTAMP DEFAULT NOW()
            );

            CREATE INDEX IF NOT EXISTS idx_products_category ONproducts(category);
            CREATE INDEX IF NOT EXISTS idx_products_name ON products(name);
            CREATE INDEX IF EXISTS idx_products_price ON products(price);
            `);
            console.log('Product Service: Products table ready');
            
    }catch(error){
        console.error('Database init error:', error.message);
    }
}

initDB();

//-------------REGUISTER WITH  CONSUL----------
const registerWithConsul = async()=> {
    const serviceId = `${SERVICE_NAME}-${PORT}-${Date.now()}`;
    await consul.registeredService(SERVICE_NAME, serviceId,PORT,'/health',['product',v1]);
};

//--------------shutdown handler------------

process.on('SIGTERM', async()=>{
    console.log(`Shutting down ${SERVICE_NAME}...`);
    process.exit(0);
    
});

//--------start server---------
app.listen(PORT, async () => {
    console.log(`${SERVICE_NAME} running on port ${PORT}`);
    console.log(`Instance: ${process.env.HOSTNAME || 'single'}`);
    await registerWithConsul();
});