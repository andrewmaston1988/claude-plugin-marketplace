import { HttpInterceptorFn } from '@angular/common/http';
import { inject } from '@angular/core';
import { TokenService } from './token.service';

export const tokenInterceptor: HttpInterceptorFn = (req, next) => {
  const token = inject(TokenService).token;
  if (!token || !req.url.startsWith('/api')) {
    return next(req);
  }
  return next(req.clone({ params: req.params.set('t', token) }));
};
