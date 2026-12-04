<?php

Route::post('/orders/{id}', [Orders::class, 'update']);
