const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;

const authenticate = async (req, res, next) => {
    try{
        const authHeader = req.headers.authorization;

        if(!authHeader){
            return res.status(401).json({ error: 'No token provided' });
        }

        const token = authHeader.split(' ')[1];

        if(!token) {
            return res.status(401).json({ error: 'Invalid token format'});
        }

        const decoded=jwt.verify(token, JWT_SECRET);

        req.user = {
            id: decoded.userId,
            username: decoded.username,
            email: decoded.email,
            role: decoded.role || 'user'
        };

        next();

    }catch(error){
        if(error.name==='TokenExpiredError'){
            return res.status(401).json({ error: 'Token expired'});
        }
        if(error.name==='JsonWebTokenError'){
            return res.status(500).json({ error: 'Invalid Token'});
        }
    }
    const authorizedAdmin = ( req, res, next)=>{
        if(req.user.role !=='admin'){
            return res.status(403).json({error: 'Admin access required'});
        }
        next();
    }

}

module.exports = { authenticate,authorizedAdmin }